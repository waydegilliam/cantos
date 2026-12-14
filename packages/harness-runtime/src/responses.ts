import { randomUUID } from "node:crypto"

import type {
	ConversationItem,
	ConversationItemProvider,
	HarnessRunContext,
	ResponseStreamEvent,
	ResponseUsage
} from "@cantos/core"

/** Returns true when `value` is a non-null, non-array plain object record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parses a JSON string and returns it only when the top-level value is a plain object. */
function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
	if (raw.trim().length === 0) {
		return undefined
	}
	try {
		const parsed: unknown = JSON.parse(raw)
		return isPlainRecord(parsed) ? parsed : undefined
	} catch {
		return undefined
	}
}

/** Accumulates per-round token usage into a running response total. */
function addResponseUsage(total: ResponseUsage, next: ResponseUsage): void {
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

/** Builds a terminal `response.completed` event for an aborted or failed adapter run. */
function formatResponseErrorEvent(
	run: Pick<HarnessRunContext, "responseId" | "abortSignal">,
	totalUsage: ResponseUsage,
	error: unknown
): ResponseStreamEvent {
	if (run.abortSignal.aborted) {
		return { type: "response.completed", response_id: run.responseId, status: "cancelled", usage: totalUsage }
	}
	const message = error instanceof Error ? error.message : String(error)
	return {
		type: "response.completed",
		response_id: run.responseId,
		status: "failed",
		usage: totalUsage,
		error: message
	}
}

interface ToolCallInput {
	callId: string
	name: string
	arguments: string
	isCustom?: boolean
}

interface ToolExecutionResult {
	output: string
	isError: boolean
}

/**
 * Emits `function_call` and `function_call_output` stream lifecycle events around a tool execution.
 *
 * Keeps tool-call event framing and duration tracking identical across emulated
 * harness adapters without duplicating boilerplate in each provider loop.
 */
async function* emitToolCallExecution(
	call: ToolCallInput,
	provider: ConversationItemProvider,
	execute: () => Promise<ToolExecutionResult>
): AsyncGenerator<ResponseStreamEvent, ToolExecutionResult> {
	const callItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call",
		call_id: call.callId,
		name: call.name,
		arguments: call.arguments,
		...(call.isCustom === undefined ? {} : { is_custom: call.isCustom }),
		provider,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: callItem }
	yield { type: "response.output_item.done", item: callItem }

	const startedAt = Date.now()
	const result = await execute()
	const outputItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call_output",
		call_id: call.callId,
		output: result.output,
		is_error: result.isError,
		duration_ms: Date.now() - startedAt,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: outputItem }
	yield { type: "response.output_item.done", item: outputItem }
	return result
}

export { addResponseUsage, emitToolCallExecution, formatResponseErrorEvent, isPlainRecord, parseJsonRecord }
