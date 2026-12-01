import type { CantosStore } from "#/database/store.ts"
import { type Context, Hono } from "hono"
import { z } from "zod"

import { ConversationCreateRequest, ConversationItem, ModelId } from "@cantos/core"

const UpdateConversation = z.object({
	title: z.string().min(1).max(200).optional(),
	default_account_id: z.string().optional(),
	default_model: ModelId.optional()
})

const AppendItems = z.object({
	items: z.array(ConversationItem).min(1)
})

async function handleCreateConversation(ctx: Context, store: CantosStore): Promise<Response> {
	const rawBody: unknown = await ctx.req.json().catch(() => ({}))
	const parsed = ConversationCreateRequest.safeParse(rawBody)
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const conversation = await store.createConversation({
		title: parsed.data.title,
		defaultAccountId: parsed.data.default_account_id,
		defaultModel: parsed.data.default_model,
		metadata: parsed.data.metadata
	})
	return ctx.json(conversation, 201)
}

async function handleUpdateConversation(ctx: Context, store: CantosStore): Promise<Response> {
	const id = ctx.req.param("id") ?? ""
	const parsed = UpdateConversation.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const updated = await store.updateConversation(id, {
		title: parsed.data.title,
		defaultAccountId: parsed.data.default_account_id,
		defaultModel: parsed.data.default_model
	})
	return updated === undefined ? ctx.json({ error: "Conversation not found" }, 404) : ctx.json(updated)
}

async function handleAppendItems(ctx: Context, store: CantosStore): Promise<Response> {
	const conversation = await store.getConversation(ctx.req.param("id") ?? "")
	if (conversation === undefined) {
		return ctx.json({ error: "Conversation not found" }, 404)
	}
	const parsed = AppendItems.safeParse(await ctx.req.json().catch(() => undefined))
	if (!parsed.success) {
		return ctx.json({ error: parsed.error.message }, 400)
	}
	const appended = await store.appendItems(conversation.id, parsed.data.items)
	return ctx.json({ object: "list", data: appended }, 201)
}

/** Registers OpenAI-Responses-API-style /v1/conversations routes. */
function createConversationsRoutes(store: CantosStore): Hono {
	const router = new Hono()
	router.get("/", async (ctx) => ctx.json({ object: "list", data: await store.listConversations() }))
	router.post("/", (ctx) => handleCreateConversation(ctx, store))
	router.get("/:id", async (ctx) => {
		const conversation = await store.getConversation(ctx.req.param("id"))
		return conversation === undefined ? ctx.json({ error: "Conversation not found" }, 404) : ctx.json(conversation)
	})
	router.patch("/:id", (ctx) => handleUpdateConversation(ctx, store))
	router.delete("/:id", async (ctx) => {
		const deleted = await store.deleteConversation(ctx.req.param("id"))
		return deleted
			? ctx.json({ id: ctx.req.param("id"), deleted: true })
			: ctx.json({ error: "Conversation not found" }, 404)
	})
	router.post("/:id/items", (ctx) => handleAppendItems(ctx, store))
	return router
}

export { createConversationsRoutes }
