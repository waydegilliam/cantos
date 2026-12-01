import type { ClaudeContentBlock, ClaudeMessage } from "#/client/messages.ts"
import { z } from "zod"

import type { ConversationItem } from "@cantos/core"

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

/** Converts unified Responses-API ConversationItem[] (including Codex items) into alternating Claude Messages. */
function historyToClaudeMessages(history: readonly ConversationItem[]): ClaudeMessage[] {
	const messages: ClaudeMessage[] = []
	for (const item of history) {
		appendHistoryItem(messages, item)
	}
	return messages
}

export { historyToClaudeMessages }
