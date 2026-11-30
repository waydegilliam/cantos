import type { AccountRecord, CantosStore } from "#/database/store.ts"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { randomUUID } from "node:crypto"

import {
	type AccountCredential,
	type ConversationItem,
	CreateResponseRequestSchema,
	type HarnessAdapter,
	type ProviderKind,
	type VirtualToolEnvironment
} from "@cantos/core"

interface ResponsesRouteDeps {
	store: CantosStore
	adapters: Readonly<Record<ProviderKind, HarnessAdapter>>
	getVirtualEnv: (conversationId: string) => VirtualToolEnvironment
}

function buildAccountCredential(account: AccountRecord, store: CantosStore): AccountCredential {
	if (account.credentials.kind === "api_key") {
		return {
			kind: "api_key",
			apiKey: account.credentials.apiKey ?? "",
			baseUrl: account.credentials.baseUrl
		}
	}
	return {
		kind: "oauth",
		accessToken: account.credentials.accessToken ?? "",
		refreshToken: account.credentials.refreshToken,
		expiresAt: account.credentials.expiresAt,
		externalAccountId: account.externalAccountId,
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

/** Registers OpenAI-Responses-API-style POST /v1/responses (SSE) and cancel routes. */
function createResponsesRoutes(deps: ResponsesRouteDeps): Hono {
	const router = new Hono()
	const activeRuns = new Map<string, AbortController>()

	router.post("/", async (ctx) => {
		const parsed = CreateResponseRequestSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}

		const conversation = await deps.store.getConversation(parsed.data.conversation)
		if (conversation === undefined) {
			return ctx.json({ error: "Conversation not found" }, 404)
		}

		const account = await deps.store.getAccount(parsed.data.account_id)
		if (account === undefined) {
			return ctx.json({ error: "Account not found" }, 404)
		}

		const adapter = deps.adapters[account.provider]
		const now = Date.now()
		const inputItems: ConversationItem[] =
			typeof parsed.data.input === "string"
				? [
						{
							id: `item_${randomUUID()}`,
							type: "message",
							role: "user",
							content: [{ type: "input_text", text: parsed.data.input }],
							created_at: now
						}
					]
				: parsed.data.input

		await deps.store.appendItems(conversation.id, inputItems)

		if (conversation.title === "New Chat") {
			const nextTitle = deriveTitleFromItems(inputItems)
			if (nextTitle !== undefined) {
				await deps.store.updateConversation(conversation.id, {
					title: nextTitle,
					defaultAccountId: account.id,
					defaultModel: parsed.data.model
				})
			}
		} else {
			await deps.store.updateConversation(conversation.id, {
				defaultAccountId: account.id,
				defaultModel: parsed.data.model
			})
		}

		const history: ConversationItem[] = [...conversation.items, ...inputItems]
		const responseId = `resp_${randomUUID()}`
		const controller = new AbortController()
		activeRuns.set(responseId, controller)

		const credential = buildAccountCredential(account, deps.store)
		const virtualEnv = deps.getVirtualEnv(conversation.id)

		return streamSSE(ctx, async (stream) => {
			stream.onAbort(() => {
				controller.abort(new Error("Client disconnected"))
			})
			try {
				for await (const event of adapter.streamResponse({
					responseId,
					conversationId: conversation.id,
					accountId: account.id,
					credential,
					history,
					model: parsed.data.model,
					thinking: parsed.data.thinking,
					virtualEnv,
					abortSignal: controller.signal
				})) {
					if (event.type === "response.output_item.done") {
						await deps.store.appendItems(conversation.id, [event.item])
					}
					await stream.writeSSE({
						event: event.type,
						data: JSON.stringify(event)
					})
				}
			} finally {
				activeRuns.delete(responseId)
			}
		})
	})

	router.post("/:id/cancel", (ctx) => {
		const controller = activeRuns.get(ctx.req.param("id"))
		if (controller === undefined) {
			return ctx.json({ error: "Response is not active" }, 404)
		}
		controller.abort(new Error("Cancelled by user"))
		return ctx.json({ id: ctx.req.param("id"), status: "cancelled" })
	})

	return router
}

export { createResponsesRoutes }
export type { ResponsesRouteDeps }
