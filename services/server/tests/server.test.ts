import { createServerApp } from "#/app.ts"
import { MemoryStore } from "#/database/memory-store.ts"
import { JustBashVirtualEnvironment } from "#/runtime/virtual-env.ts"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { ConversationDetail, type HarnessAdapter, ModelId, ResponseStreamEvent } from "@cantos/core"

function createFakeAdapter(id: "claude" | "codex", replyPrefix: string): HarnessAdapter {
	return {
		id,
		async *streamResponse(ctx) {
			await Promise.resolve()
			const model = ModelId.parse(ctx.model ?? (id === "claude" ? "claude-opus-5-5" : "gpt-6.2-sol"))
			const provider = { type: id, model, account_id: ctx.accountId }
			yield {
				type: "response.created",
				response_id: ctx.responseId,
				conversation_id: ctx.conversationId,
				provider: id,
				account_id: ctx.accountId,
				model
			}
			const itemId = `item_${id}_${ctx.history.length}`
			const text = `${replyPrefix} (seen ${ctx.history.length} items)`
			yield {
				type: "response.output_item.added",
				item: {
					id: itemId,
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "" }],
					provider,
					created_at: Date.now()
				}
			}
			yield { type: "response.output_text.delta", item_id: itemId, delta: text }
			yield {
				type: "response.output_item.done",
				item: {
					id: itemId,
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text }],
					provider,
					created_at: Date.now()
				}
			}
			yield {
				type: "response.completed",
				response_id: ctx.responseId,
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5 }
			}
		}
	}
}

function parseSseData(raw: string): ResponseStreamEvent[] {
	return raw
		.split("\n\n")
		.map((block) => block.split("\n").find((line) => line.startsWith("data:")))
		.filter((line): line is string => line !== undefined)
		.map((line) => ResponseStreamEvent.parse(JSON.parse(line.slice(5).trim())))
}

const AccountWrapSchema = z.object({ account: z.object({ id: z.string() }) })
const AccountListSchema = z.object({ accounts: z.array(z.unknown()) })
const IdSchema = z.object({ id: z.string() })

describe("Singleplayer @cantos/server routes", () => {
	it("connects multiple Claude & Codex accounts and switches between them in one conversation", async () => {
		const store = new MemoryStore()
		const env = new JustBashVirtualEnvironment()
		const app = createServerApp({
			store,
			adapters: {
				claude: createFakeAdapter("claude", "Claude reply"),
				codex: createFakeAdapter("codex", "Codex reply")
			},
			getVirtualEnv: () => env
		})

		const claudeAcctRes = await app.request("/api/accounts/api-key", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "claude", label: "Work Claude", apiKey: "sk-ant-1" })
		})
		expect(claudeAcctRes.status).toBe(201)
		const { account: claudeAccount } = AccountWrapSchema.parse(await claudeAcctRes.json())

		const codexAcctRes = await app.request("/api/accounts/api-key", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider: "codex", label: "Personal Codex", apiKey: "sk-openai-1" })
		})
		expect(codexAcctRes.status).toBe(201)
		const { account: codexAccount } = AccountWrapSchema.parse(await codexAcctRes.json())

		const listRes = await app.request("/api/accounts")
		const listAccts = AccountListSchema.parse(await listRes.json())
		expect(listAccts.accounts).toHaveLength(2)

		const convRes = await app.request("/v1/conversations", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({})
		})
		expect(convRes.status).toBe(201)
		const conv = IdSchema.parse(await convRes.json())

		// Turn 1: Claude
		const turn1 = await app.request("/v1/responses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ conversation: conv.id, input: "Hello Claude", account_id: claudeAccount.id })
		})
		expect(turn1.status).toBe(200)
		const turn1Events = parseSseData(await turn1.text())
		expect(turn1Events.some((ev) => ev.type === "response.completed" && ev.status === "completed")).toBe(true)

		// Turn 2: Switch to Codex in the exact same conversation
		const turn2 = await app.request("/v1/responses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ conversation: conv.id, input: "Now Codex take over", account_id: codexAccount.id })
		})
		expect(turn2.status).toBe(200)
		const turn2Events = parseSseData(await turn2.text())
		expect(turn2Events.some((ev) => ev.type === "response.completed" && ev.status === "completed")).toBe(true)

		// Verify persisted flat items & auto-title
		const detailRes = await app.request(`/v1/conversations/${conv.id}`)
		const detail = ConversationDetail.parse(await detailRes.json())
		expect(detail.title).toBe("Hello Claude")
		expect(detail.items).toHaveLength(4)
		expect(detail.items[1]).toMatchObject({ type: "message", role: "assistant", provider: { type: "claude" } })
		expect(detail.items[3]).toMatchObject({
			type: "message",
			role: "assistant",
			provider: { type: "codex" },
			content: [{ type: "output_text", text: "Codex reply (seen 3 items)" }]
		})
	})
})
