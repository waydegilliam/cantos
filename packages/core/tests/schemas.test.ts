import {
	ConversationDetailSchema,
	ConversationItemSchema,
	CreateResponseRequestSchema,
	ResponseStreamEventSchema
} from "#/index.ts"
import { describe, expect, it } from "vitest"

function sampleItems(now: number) {
	return [
		{
			id: "item_1",
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "Hello" }],
			created_at: now
		},
		{
			id: "item_2",
			type: "reasoning",
			summary: "Thinking about tools",
			signature: "sig_abc",
			provider: "claude",
			account_id: "acct_1",
			model: "claude-opus-5-5",
			created_at: now
		},
		{
			id: "item_3",
			type: "function_call",
			call_id: "call_1",
			name: "Read",
			arguments: '{"file_path":"README.md"}',
			provider: "claude",
			account_id: "acct_1",
			created_at: now
		},
		{
			id: "item_4",
			type: "function_call_output",
			call_id: "call_1",
			output: "# Cantos",
			duration_ms: 4,
			created_at: now
		},
		{
			id: "item_5",
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "Done." }],
			provider: "codex",
			account_id: "acct_2",
			model: "gpt-6.2-sol",
			created_at: now
		}
	]
}

describe("ConversationItem & ConversationDetail schemas", () => {
	it("validates flat Responses-API items and conversation detail", () => {
		const now = Date.now()
		const items = sampleItems(now)
		for (const item of items) {
			expect(ConversationItemSchema.safeParse(item).success).toBe(true)
		}
		const detail = ConversationDetailSchema.safeParse({
			id: "conv_123",
			object: "conversation",
			title: "Test Chat",
			metadata: {},
			created_at: now,
			updated_at: now,
			items
		})
		expect(detail.success).toBe(true)
	})
})

describe("CreateResponseRequest & ResponseStreamEvent schemas", () => {
	it("validates response requests and SSE event frames", () => {
		expect(
			CreateResponseRequestSchema.safeParse({
				conversation: "conv_123",
				input: "Switch to codex and explain this repo",
				account_id: "acct_2",
				model: "gpt-6.2-sol"
			}).success
		).toBe(true)

		expect(
			ResponseStreamEventSchema.safeParse({
				type: "response.output_text.delta",
				item_id: "item_5",
				delta: "Hello"
			}).success
		).toBe(true)

		expect(
			ResponseStreamEventSchema.safeParse({
				type: "response.completed",
				response_id: "resp_1",
				status: "completed",
				usage: { input_tokens: 120, output_tokens: 45, cached_tokens: 80 }
			}).success
		).toBe(true)
	})
})
