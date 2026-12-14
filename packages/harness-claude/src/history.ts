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

function appendHistoryItem(messages: ClaudeMessage[], item: ConversationItem, callNames: Map<string, string>): void {
	if (item.type === "message") {
		const text = item.content.map((part) => part.text).join("\n")
		if (text.length > 0) {
			pushClaudeBlock(messages, item.role === "assistant" ? "assistant" : "user", { type: "text", text })
		}
	} else if (item.type === "reasoning") {
		if (item.provider.type !== "claude") {
			return
		}
		if (item.redacted_data !== undefined) {
			pushClaudeBlock(messages, "assistant", { type: "redacted_thinking", data: item.redacted_data })
		} else if (item.signature !== undefined && item.summary.length > 0) {
			pushClaudeBlock(messages, "assistant", {
				type: "thinking",
				thinking: item.summary,
				signature: item.signature
			})
		}
	} else if (item.type === "function_call") {
		callNames.set(item.call_id, item.name)
		pushClaudeBlock(messages, "assistant", {
			type: "tool_use",
			id: item.call_id,
			name: item.name,
			input: parseJsonRecord(item.arguments) ?? { input: item.arguments }
		})
	} else {
		const isError = item.is_error === true
		const includeIsError = isError || callNames.get(item.call_id) === "Bash"
		pushClaudeBlock(messages, "user", {
			type: "tool_result",
			tool_use_id: item.call_id,
			content: item.output,
			...(includeIsError ? { is_error: isError } : {})
		})
	}
}

/**
 * Converts unified `ConversationItem[]` history into alternating Claude Messages.
 *
 * Merges consecutive same-role blocks to satisfy Anthropic's strict role
 * alternation requirement, forwards Claude thinking/redacted_thinking blocks
 * with their cryptographic proofs, and matches live tool-result `is_error`
 * omission rules across turns.
 */
function historyToClaudeMessages(history: readonly ConversationItem[]): ClaudeMessage[] {
	const messages: ClaudeMessage[] = []
	const callNames = new Map<string, string>()
	for (const item of history) {
		appendHistoryItem(messages, item, callNames)
	}
	return messages
}

export { historyToClaudeMessages }
