import type { CantosStore } from "#/database/store.ts"
import { type Context, Hono } from "hono"
import { randomUUID } from "node:crypto"
import { z } from "zod"

import { Provider, type ProviderAccount } from "@cantos/core"
import { completeClaudeSubscriptionLogin, startClaudeSubscriptionLogin } from "@cantos/harness-claude"
import { startChatGptLogin } from "@cantos/harness-codex"

const ConnectApiKey = z.object({
	provider: Provider,
	label: z.string().min(1).max(120),
	apiKey: z.string().min(1),
	baseUrl: z.url().optional()
})

const StartOauth = z.object({
	provider: Provider,
	label: z.string().min(1).max(120).optional()
})

const CompleteOauth = z.object({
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
	account?: ProviderAccount
	error?: string
}

interface PendingCodexFlow {
	provider: "codex"
	mode: "loopback"
	label: string
	status: "pending" | "completed" | "failed"
	account?: ProviderAccount
	error?: string
	cancel: () => Promise<void>
}

type PendingOauthFlow = PendingClaudeFlow | PendingCodexFlow

interface AccountsContext {
	store: CantosStore
	flows: Map<string, PendingOauthFlow>
	fetchImpl: typeof fetch
}

async function handleConnectApiKey(ctx: Context, store: CantosStore): Promise<Response> {
	const parsed = ConnectApiKey.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const account = await store.createAccount({
		provider: parsed.data.provider,
		authType: "api_key",
		label: parsed.data.label,
		credentials: { type: "api_key", apiKey: parsed.data.apiKey, baseUrl: parsed.data.baseUrl }
	})
	return ctx.json({ account }, 201)
}

async function startCodexFlow(
	flowId: string,
	label: string,
	deps: AccountsContext
): Promise<{ flowId: string; provider: "codex"; mode: "loopback"; authorizeUrl: string }> {
	const started = await startChatGptLogin({ fetchImpl: deps.fetchImpl })
	const flow: PendingCodexFlow = {
		provider: "codex",
		mode: "loopback",
		label,
		status: "pending",
		cancel: started.cancel
	}
	deps.flows.set(flowId, flow)

	void started
		.complete()
		.then(async (tokens) => {
			flow.account = await deps.store.createAccount({
				provider: "codex",
				authType: "oauth",
				label: tokens.email ?? flow.label,
				email: tokens.email,
				providerAccountId: tokens.providerAccountId,
				credentials: {
					type: "oauth",
					accessToken: tokens.accessToken,
					refreshToken: tokens.refreshToken,
					expiresAt: tokens.expiresAt
				}
			})
			flow.status = "completed"
		})
		.catch((error: unknown) => {
			flow.status = "failed"
			flow.error = error instanceof Error ? error.message : String(error)
		})

	return { flowId, provider: "codex", mode: "loopback", authorizeUrl: started.authorizeUrl }
}

async function handleStartOauth(ctx: Context, deps: AccountsContext): Promise<Response> {
	const parsed = StartOauth.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const flowId = `oauth_${randomUUID()}`
	if (parsed.data.provider === "claude") {
		const started = startClaudeSubscriptionLogin()
		deps.flows.set(flowId, {
			provider: "claude",
			mode: "manual_code",
			label: parsed.data.label ?? "Claude OAuth",
			verifier: started.verifier,
			state: started.state,
			status: "pending"
		})
		return ctx.json({ flowId, provider: "claude", mode: "manual_code", authorizeUrl: started.authorizeUrl })
	}
	return ctx.json(await startCodexFlow(flowId, parsed.data.label ?? "Codex OAuth", deps))
}

async function finalizeClaudeOauth(
	flow: PendingClaudeFlow,
	input: { code: string; label?: string },
	deps: AccountsContext
): Promise<ProviderAccount> {
	const tokens = await completeClaudeSubscriptionLogin({
		code: input.code,
		verifier: flow.verifier,
		state: flow.state,
		fetchImpl: deps.fetchImpl
	})
	const account = await deps.store.createAccount({
		provider: "claude",
		authType: "oauth",
		label: input.label ?? flow.label,
		credentials: {
			type: "oauth",
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken,
			expiresAt: tokens.expiresAt
		}
	})
	flow.status = "completed"
	flow.account = account
	return account
}

async function runClaudeOauthCompletion(
	ctx: Context,
	req: { flow: PendingClaudeFlow; input: { code: string; label?: string } },
	deps: AccountsContext
): Promise<Response> {
	try {
		const account = await finalizeClaudeOauth(req.flow, req.input, deps)
		return ctx.json({ account }, 201)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		req.flow.status = "failed"
		req.flow.error = message
		return ctx.json({ error: message }, 400)
	}
}

async function handleCompleteOauth(ctx: Context, deps: AccountsContext): Promise<Response> {
	const parsed = CompleteOauth.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const flow = deps.flows.get(parsed.data.flowId)
	if (flow?.provider !== "claude") {
		return ctx.json({ error: "Unknown or non-Claude OAuth flow" }, 404)
	}
	return runClaudeOauthCompletion(ctx, { flow, input: parsed.data }, deps)
}

/** Registers /api/accounts routes for multi-account Claude & Codex OAuth + API-key management. */
function createAccountsRoutes(store: CantosStore, fetchImpl: typeof fetch = fetch): Hono {
	const router = new Hono()
	const deps: AccountsContext = { store, flows: new Map(), fetchImpl }

	router.get("/", async (ctx) => ctx.json({ accounts: await store.listAccounts() }))
	router.post("/api-key", (ctx) => handleConnectApiKey(ctx, store))
	router.post("/oauth/start", (ctx) => handleStartOauth(ctx, deps))
	router.post("/oauth/complete", (ctx) => handleCompleteOauth(ctx, deps))
	router.get("/oauth/:flowId", (ctx) => {
		const flow = deps.flows.get(ctx.req.param("flowId"))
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
		return deleted ? ctx.json({ deleted: true }) : ctx.json({ error: "Account not found" }, 404)
	})
	return router
}

export { createAccountsRoutes }
