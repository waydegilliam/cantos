import type { ClaudeContentBlock, ClaudeMessage } from "#/client/messages.ts"

import type { ConversationItem } from "@cantos/core"
import { parseJsonRecord } from "@cantos/harness-runtime"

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
			input: parseJsonRecord(item.arguments) ?? { input: item.arguments }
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

export { historyToClaudeMessages }
