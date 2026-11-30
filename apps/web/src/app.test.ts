import { describe, expect, it } from "vitest"

import type { ConversationItem } from "@cantos/core"

import { applyStreamEvent } from "./stream-state"

describe("applyStreamEvent", () => {
	it("accumulates Responses-API added, delta, and done events into flat items", () => {
		const now = Date.now()
		let items: ConversationItem[] = []

		items = applyStreamEvent(items, {
			type: "response.output_item.added",
			item: {
				id: "item_r1",
				type: "reasoning",
				summary: "",
				provider: "claude",
				account_id: "acct_1",
				model: "claude-opus-5-5",
				created_at: now
			}
		})
		items = applyStreamEvent(items, {
			type: "response.reasoning_summary_text.delta",
			item_id: "item_r1",
			delta: "Checking files"
		})
		items = applyStreamEvent(items, {
			type: "response.output_item.added",
			item: {
				id: "item_m1",
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "" }],
				provider: "claude",
				account_id: "acct_1",
				model: "claude-opus-5-5",
				created_at: now
			}
		})
		items = applyStreamEvent(items, { type: "response.output_text.delta", item_id: "item_m1", delta: "Hello " })
		items = applyStreamEvent(items, { type: "response.output_text.delta", item_id: "item_m1", delta: "world!" })

		expect(items).toHaveLength(2)
		expect(items[0]).toMatchObject({ type: "reasoning", summary: "Checking files" })
		expect(items[1]).toMatchObject({ type: "message", content: [{ type: "output_text", text: "Hello world!" }] })
	})
})
