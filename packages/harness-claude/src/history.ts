import type { ClaudeContentBlock, ClaudeMessage } from "#/client/messages.ts"
import { z } from "zod"

import type { ConversationItem, ConversationItemProvider } from "@cantos/core"

const JsonRecordSchema = z.record(z.string(), z.unknown())

function parseToolInput(raw: string): Record<string, unknown> {
	try {
		const parsed = JsonRecordSchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : { input: raw }
	} catch {
		return { input: raw }
	}
}

function pushClaudeBlock(messages: ClaudeMessage[], role: "user" | "assistant", block: ClaudeContentBlock): void {
	const last = messages.at(-1)
	if (last !== undefined && last.role === role) {
		last.content.push(block)
		return
	}
	messages.push({ role, content: [block] })
}

function appendHistoryItem(messages: ClaudeMessage[], item: ConversationItem): void {
	if (item.type === "message") {
		const text = item.content.map((part) => part.text).join("\n")
		if (text.length > 0) {
			pushClaudeBlock(messages, item.role === "assistant" ? "assistant" : "user", { type: "text", text })
		}
	} else if (item.type === "reasoning") {
		if (item.provider.type === "claude" && item.signature !== undefined && item.summary.length > 0) {
			pushClaudeBlock(messages, "assistant", {
				type: "thinking",
				thinking: item.summary,
				signature: item.signature
			})
		}
	} else if (item.type === "function_call") {
		pushClaudeBlock(messages, "assistant", {
			type: "tool_use",
			id: item.call_id,
			name: item.name,
			input: parseToolInput(item.arguments)
		})
	} else {
		pushClaudeBlock(messages, "user", {
			type: "tool_result",
			tool_use_id: item.call_id,
			content: item.output,
			is_error: item.is_error
		})
	}
}

/**
 * Converts unified `ConversationItem[]` history into alternating Claude Messages.
 *
 * Merges consecutive same-role blocks to satisfy Anthropic's strict role
 * alternation requirement, and forwards thinking blocks only when they carry
 * a Claude-issued cryptographic `signature` so cross-provider turns (e.g. from
 * Codex) are not rejected by the Messages API.
 */
function historyToClaudeMessages(history: readonly ConversationItem[]): ClaudeMessage[] {
	const messages: ClaudeMessage[] = []
	for (const item of history) {
		appendHistoryItem(messages, item)
	}
	return messages
}

function makeTextItem(id: string, text: string, provider: ConversationItemProvider): ConversationItem {
	return {
		id,
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text }],
		provider,
		created_at: Date.now()
	}
}

function makeReasoningItem(
	id: string,
	summary: string,
	opts: { provider: ConversationItemProvider; signature?: string }
): ConversationItem {
	return {
		id,
		type: "reasoning",
		summary,
		signature: opts.signature,
		provider: opts.provider,
		created_at: Date.now()
	}
}

export { historyToClaudeMessages, makeReasoningItem, makeTextItem }
