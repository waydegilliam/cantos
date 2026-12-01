import type { CodexInputItem, CodexToolCall } from "#/client/responses.ts"
import { captureCodexContext, computeCodexContextDelta } from "#/context.ts"

import type { ConversationItem, ResponseUsage } from "@cantos/core"

function resolveMessageRole(role: string): "user" | "assistant" | "developer" {
	if (role === "assistant" || role === "developer") {
		return role
	}
	return "user"
}

function appendFunctionCall(
	items: CodexInputItem[],
	item: Extract<ConversationItem, { type: "function_call" }>,
	customCallIds: Set<string>
): void {
	if (item.is_custom === true) {
		customCallIds.add(item.call_id)
		items.push({ type: "custom_tool_call", call_id: item.call_id, name: item.name, input: item.arguments })
	} else {
		items.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments })
	}
}

function appendHistoryItem(items: CodexInputItem[], item: ConversationItem, customCallIds: Set<string>): void {
	if (item.type === "message") {
		const role = resolveMessageRole(item.role)
		const text = item.content.map((part) => part.text).join("\n")
		if (text.length > 0) {
			items.push({
				type: "message",
				role,
				content: [{ type: role === "assistant" ? "output_text" : "input_text", text }]
			})
		}
	} else if (item.type === "function_call") {
		appendFunctionCall(items, item, customCallIds)
	} else if (item.type === "function_call_output") {
		items.push(
			customCallIds.has(item.call_id)
				? { type: "custom_tool_call_output", call_id: item.call_id, output: item.output }
				: { type: "function_call_output", call_id: item.call_id, output: item.output }
		)
	}
}

/** Converts unified Responses-API ConversationItem[] (including Claude items) into Codex input items. */
function historyToCodexInput(history: readonly ConversationItem[], cwd: string, agentsMd?: string): CodexInputItem[] {
	const items: CodexInputItem[] = []
	const contextText = computeCodexContextDelta(undefined, captureCodexContext(cwd, agentsMd))
	if (contextText !== undefined) {
		items.push({ type: "message", role: "user", content: [{ type: "input_text", text: contextText }] })
	}
	const customCallIds = new Set<string>()
	for (const item of history) {
		appendHistoryItem(items, item, customCallIds)
	}
	return items
}

function pushCodexToolInput(input: CodexInputItem[], call: CodexToolCall): void {
	input.push(
		call.kind === "custom"
			? { type: "custom_tool_call", call_id: call.callId, name: call.name, input: call.rawInput }
			: { type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawInput }
	)
}

function pushCodexToolOutput(input: CodexInputItem[], call: CodexToolCall, output: string): void {
	input.push(
		call.kind === "custom"
			? { type: "custom_tool_call_output", call_id: call.callId, output }
			: { type: "function_call_output", call_id: call.callId, output }
	)
}

function addCodexUsage(total: ResponseUsage, next: ResponseUsage): void {
	if (next.input_tokens !== undefined) {
		total.input_tokens = (total.input_tokens ?? 0) + next.input_tokens
	}
	if (next.output_tokens !== undefined) {
		total.output_tokens = (total.output_tokens ?? 0) + next.output_tokens
	}
	if (next.cached_tokens !== undefined) {
		total.cached_tokens = (total.cached_tokens ?? 0) + next.cached_tokens
	}
}

export { addCodexUsage, historyToCodexInput, pushCodexToolInput, pushCodexToolOutput }
