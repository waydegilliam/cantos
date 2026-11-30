import type { CantosStore } from "#/database/store.ts"
import { Hono } from "hono"
import { z } from "zod"

import { ConversationItemSchema, CreateConversationRequestSchema } from "@cantos/core"

const UpdateConversationSchema = z.object({
	title: z.string().min(1).max(200).optional(),
	default_account_id: z.string().optional(),
	default_model: z.string().optional()
})

const AppendItemsSchema = z.object({
	items: z.array(ConversationItemSchema).min(1)
})

/** Registers OpenAI-Responses-API-style /v1/conversations routes. */
function createConversationsRoutes(store: CantosStore): Hono {
	const router = new Hono()

	router.get("/", async (ctx) => {
		const data = await store.listConversations()
		return ctx.json({ object: "list", data })
	})

	router.post("/", async (ctx) => {
		const rawBody: unknown = await ctx.req.json().catch(() => ({}))
		const parsed = CreateConversationRequestSchema.safeParse(rawBody)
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
	})

	router.get("/:id", async (ctx) => {
		const conversation = await store.getConversation(ctx.req.param("id"))
		if (conversation === undefined) {
			return ctx.json({ error: "Conversation not found" }, 404)
		}
		return ctx.json(conversation)
	})

	router.patch("/:id", async (ctx) => {
		const parsed = UpdateConversationSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}
		const updated = await store.updateConversation(ctx.req.param("id"), {
			title: parsed.data.title,
			defaultAccountId: parsed.data.default_account_id,
			defaultModel: parsed.data.default_model
		})
		if (updated === undefined) {
			return ctx.json({ error: "Conversation not found" }, 404)
		}
		return ctx.json(updated)
	})

	router.delete("/:id", async (ctx) => {
		const deleted = await store.deleteConversation(ctx.req.param("id"))
		if (!deleted) {
			return ctx.json({ error: "Conversation not found" }, 404)
		}
		return ctx.json({ id: ctx.req.param("id"), deleted: true })
	})

	router.post("/:id/items", async (ctx) => {
		const conversation = await store.getConversation(ctx.req.param("id"))
		if (conversation === undefined) {
			return ctx.json({ error: "Conversation not found" }, 404)
		}
		const parsed = AppendItemsSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!parsed.success) {
			return ctx.json({ error: parsed.error.message }, 400)
		}
		const appended = await store.appendItems(conversation.id, parsed.data.items)
		return ctx.json({ object: "list", data: appended }, 201)
	})

	return router
}

export { createConversationsRoutes }
