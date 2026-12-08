import type { AccountRecord, CantosStore } from "#/database/store.ts"
import { type Context, Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { randomUUID } from "node:crypto"

import {
	type ConversationDetail,
	type ConversationItem,
	type HarnessAdapter,
	type HarnessToolEnvironment,
	type ModelId,
	type Provider,
	type ProviderAccountCredential,
	ResponseCreateRequest
} from "@cantos/core"

interface ResponsesRouteDeps {
	store: CantosStore
	adapters: Readonly<Record<Provider, HarnessAdapter>>
	getVirtualEnv: (conversationId: string) => HarnessToolEnvironment
}

function buildAccountCredential(account: AccountRecord, store: CantosStore): ProviderAccountCredential {
	if (account.credentials.type === "api_key") {
		return { type: "api_key", apiKey: account.credentials.apiKey ?? "", baseUrl: account.credentials.baseUrl }
	}
	return {
		type: "oauth",
		accessToken: account.credentials.accessToken ?? "",
		refreshToken: account.credentials.refreshToken,
		expiresAt: account.credentials.expiresAt,
		providerAccountId: account.providerAccountId,
		async onTokenRefresh(updated) {
			await store.updateAccountTokens(account.id, updated)
		}
	}
}

function deriveTitleFromItems(items: readonly ConversationItem[]): string | undefined {
	for (const item of items) {
		if (item.type === "message" && item.role === "user") {
			const text = item.content
				.map((part) => part.text)
				.join(" ")
				.trim()
			if (text.length > 0) {
				return text.length > 60 ? `${text.slice(0, 57)}...` : text
			}
		}
	}
	return undefined
}

function normalizeInputItems(input: string | ConversationItem[]): ConversationItem[] {
	if (typeof input !== "string") {
		return input
	}
	return [
		{
			id: `item_${randomUUID()}`,
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: input }],
			created_at: Date.now()
		}
	]
}

async function persistIncomingTurn(
	store: CantosStore,
	conversation: ConversationDetail,
	opts: { inputItems: ConversationItem[]; accountId: string; model?: ModelId }
): Promise<void> {
	await store.appendItems(conversation.id, opts.inputItems)
	const nextTitle = conversation.title === "New Chat" ? deriveTitleFromItems(opts.inputItems) : undefined
	await store.updateConversation(conversation.id, {
		title: nextTitle,
		defaultAccountId: opts.accountId,
		defaultModel: opts.model
	})
}

function streamAdapterRun(
	ctx: Context,
	deps: ResponsesRouteDeps,
	run: {
		activeRuns: Map<string, AbortController>
		conversation: ConversationDetail
		account: AccountRecord
		inputItems: ConversationItem[]
		model?: ModelId
		thinking?: ResponseCreateRequest["thinking"]
	}
): Response {
	const responseId = `resp_${randomUUID()}`
	const controller = new AbortController()
	run.activeRuns.set(responseId, controller)
	return streamSSE(ctx, async (stream) => {
		stream.onAbort(() => controller.abort(new Error("Client disconnected")))
		try {
			const adapter = deps.adapters[run.account.provider]
			for await (const event of adapter.streamResponse({
				responseId,
				conversationId: run.conversation.id,
				accountId: run.account.id,
				credential: buildAccountCredential(run.account, deps.store),
				history: [...run.conversation.items, ...run.inputItems],
				model: run.model,
				thinking: run.thinking,
				virtualEnv: deps.getVirtualEnv(run.conversation.id),
				abortSignal: controller.signal
			})) {
				if (event.type === "response.output_item.done") {
					await deps.store.appendItems(run.conversation.id, [event.item])
				}
				await stream.writeSSE({ event: event.type, data: JSON.stringify(event) })
			}
		} finally {
			run.activeRuns.delete(responseId)
		}
	})
}

async function resolveResponseTargets(
	store: CantosStore,
	req: ResponseCreateRequest
): Promise<{ ok: true; conversation: ConversationDetail; account: AccountRecord } | { ok: false; error: string }> {
	const [conversation, account] = await Promise.all([
		store.getConversation(req.conversation),
		store.getAccount(req.account_id)
	])
	if (conversation === undefined) {
		return { ok: false, error: "Conversation not found" }
	}
	if (account === undefined) {
		return { ok: false, error: "Account not found" }
	}
	return { ok: true, conversation, account }
}

async function handleCreateResponse(
	ctx: Context,
	deps: ResponsesRouteDeps,
	activeRuns: Map<string, AbortController>
): Promise<Response> {
	const parsed = ResponseCreateRequest.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const targets = await resolveResponseTargets(deps.store, parsed.data)
	if (!targets.ok) {
		return ctx.json({ error: targets.error }, 404)
	}
	const inputItems = normalizeInputItems(parsed.data.input)
	await persistIncomingTurn(deps.store, targets.conversation, {
		inputItems,
		accountId: targets.account.id,
		model: parsed.data.model
	})
	return streamAdapterRun(ctx, deps, {
		activeRuns,
		conversation: targets.conversation,
		account: targets.account,
		inputItems,
		model: parsed.data.model,
		thinking: parsed.data.thinking
	})
}

/** Registers OpenAI-Responses-API-style POST /v1/responses (SSE) and cancel routes. */
function createResponsesRoutes(deps: ResponsesRouteDeps): Hono {
	const router = new Hono()
	const activeRuns = new Map<string, AbortController>()

	router.post("/", (ctx) => handleCreateResponse(ctx, deps, activeRuns))
	router.post("/:id/cancel", (ctx) => {
		const id = ctx.req.param("id")
		const controller = activeRuns.get(id)
		if (controller === undefined) {
			return ctx.json({ error: "Response is not active" }, 404)
		}
		controller.abort(new Error("Cancelled by user"))
		return ctx.json({ id, status: "cancelled" })
	})
	return router
}

export { createResponsesRoutes }
export type { ResponsesRouteDeps }
