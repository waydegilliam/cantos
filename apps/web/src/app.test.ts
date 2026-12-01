import { describe, expect, it } from "vitest"

import type { ConversationItem, ResponseStreamEvent } from "@cantos/core"

import { applyStreamEvent } from "./stream-state"

describe("applyStreamEvent", () => {
	it("accumulates Responses-API added, delta, and done events into flat items", () => {
		const now = Date.now()
		const provider = { type: "claude" as const, model: "claude-opus-5-5" as const, account_id: "acct_1" }
		const events: ResponseStreamEvent[] = [
			{
				type: "response.output_item.added",
				item: { id: "item_r1", type: "reasoning", summary: "", provider, created_at: now }
			},
			{ type: "response.reasoning_summary_text.delta", item_id: "item_r1", delta: "Checking files" },
			{
				type: "response.output_item.added",
				item: {
					id: "item_m1",
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "" }],
					provider,
					created_at: now
				}
			},
			{ type: "response.output_text.delta", item_id: "item_m1", delta: "Hello " },
			{ type: "response.output_text.delta", item_id: "item_m1", delta: "world!" }
		]

		let items: ConversationItem[] = []
		for (const event of events) {
			items = applyStreamEvent(items, event)
		}

		expect(items).toMatchObject([
			{ type: "reasoning", summary: "Checking files" },
			{ type: "message", content: [{ type: "output_text", text: "Hello world!" }] }
		])
	})
})
