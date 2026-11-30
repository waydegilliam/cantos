import type { CantosStore } from "#/database/store.ts"
import { Hono } from "hono"
import { randomUUID } from "node:crypto"
import { z } from "zod"

import { type AccountSummary, ProviderKindSchema } from "@cantos/core"
import { completeClaudeSubscriptionLogin, startClaudeSubscriptionLogin } from "@cantos/harness-claude"
import { startChatGptLogin } from "@cantos/harness-codex"

const ConnectApiKeySchema = z.object({
	provider: ProviderKindSchema,
	label: z.string().min(1).max(120),
	apiKey: z.string().min(1),
	baseUrl: z.url().optional()
})

const StartOauthSchema = z.object({
	provider: ProviderKindSchema,
	label: z.string().min(1).max(120).optional()
})

const CompleteOauthSchema = z.object({
	flowId: z.string().min(1),
	code: z.string().min(1),
	label: z.string().min(1).max(120).optional()
})

interface PendingClaudeFlow {
	provider: "claude"
	mode: "manual_code"
	label: string
	verifier: string
	state: string
	status: "pending" | "completed" | "failed"
	account?: AccountSummary
	error?: string
}

interface PendingCodexFlow {
	provider: "codex"
	mode: "loopback"
	label: string
	status: "pending" | "completed" | "failed"
	account?: AccountSummary
	error?: string
	cancel: () => Promise<void>
}

type PendingOauthFlow = PendingClaudeFlow | PendingCodexFlow

/** Registers /api/accounts routes for multi-account Claude & Codex OAuth + API-key management. */
function createAccountsRoutes(store: CantosStore, fetchImpl: typeof fetch = fetch): Hono {
	const router = new Hono()
	const flows = new Map<string, PendingOauthFlow>()

	router.get("/", async (ctx) => {
		const accounts = await store.listAccounts()
		return ctx.json({ accounts })
	})

	router.post("/api-key", async (ctx) => {
		const parsed = ConnectApiKeySchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}
		const account = await store.createAccount({
			provider: parsed.data.provider,
			authKind: "api_key",
			label: parsed.data.label,
			credentials: {
				kind: "api_key",
				apiKey: parsed.data.apiKey,
				baseUrl: parsed.data.baseUrl
			}
		})
		return ctx.json({ account }, 201)
	})

	router.post("/oauth/start", async (ctx) => {
		const parsed = StartOauthSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}
		const flowId = `oauth_${randomUUID()}`

		if (parsed.data.provider === "claude") {
			const started = startClaudeSubscriptionLogin()
			const label = parsed.data.label ?? "Claude OAuth"
			flows.set(flowId, {
				provider: "claude",
				mode: "manual_code",
				label,
				verifier: started.verifier,
				state: started.state,
				status: "pending"
			})
			return ctx.json({ flowId, provider: "claude", mode: "manual_code", authorizeUrl: started.authorizeUrl })
		}

		const started = await startChatGptLogin({ fetchImpl })
		const label = parsed.data.label ?? "Codex OAuth"
		const flow: PendingCodexFlow = {
			provider: "codex",
			mode: "loopback",
			label,
			status: "pending",
			cancel: started.cancel
		}
		flows.set(flowId, flow)

		void started
			.complete()
			.then(async (tokens) => {
				const account = await store.createAccount({
					provider: "codex",
					authKind: "oauth",
					label: tokens.email ?? flow.label,
					email: tokens.email,
					externalAccountId: tokens.externalAccountId,
					credentials: {
						kind: "oauth",
						accessToken: tokens.accessToken,
						refreshToken: tokens.refreshToken,
						expiresAt: tokens.expiresAt
					}
				})
				flow.status = "completed"
				flow.account = account
			})
			.catch((error: unknown) => {
				flow.status = "failed"
				flow.error = error instanceof Error ? error.message : String(error)
			})

		return ctx.json({ flowId, provider: "codex", mode: "loopback", authorizeUrl: started.authorizeUrl })
	})

	router.post("/oauth/complete", async (ctx) => {
		const parsed = CompleteOauthSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}
		const flow = flows.get(parsed.data.flowId)
		if (flow?.provider !== "claude") {
			return ctx.json({ error: "Unknown or non-Claude OAuth flow" }, 404)
		}
		try {
			const tokens = await completeClaudeSubscriptionLogin({
				code: parsed.data.code,
				verifier: flow.verifier,
				state: flow.state,
				fetchImpl
			})
			const account = await store.createAccount({
				provider: "claude",
				authKind: "oauth",
				label: parsed.data.label ?? flow.label,
				credentials: {
					kind: "oauth",
					accessToken: tokens.accessToken,
					refreshToken: tokens.refreshToken,
					expiresAt: tokens.expiresAt
				}
			})
			flow.status = "completed"
			flow.account = account
			return ctx.json({ account }, 201)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			flow.status = "failed"
			flow.error = message
			return ctx.json({ error: message }, 400)
		}
	})

	router.get("/oauth/:flowId", (ctx) => {
		const flow = flows.get(ctx.req.param("flowId"))
		if (flow === undefined) {
			return ctx.json({ error: "OAuth flow not found" }, 404)
		}
		return ctx.json({
			flowId: ctx.req.param("flowId"),
			provider: flow.provider,
			mode: flow.mode,
			status: flow.status,
			account: flow.account,
			error: flow.error
		})
	})

	router.delete("/:id", async (ctx) => {
		const deleted = await store.deleteAccount(ctx.req.param("id"))
		if (!deleted) {
			return ctx.json({ error: "Account not found" }, 404)
		}
		return ctx.json({ deleted: true })
	})

	return router
}

export { createAccountsRoutes }
