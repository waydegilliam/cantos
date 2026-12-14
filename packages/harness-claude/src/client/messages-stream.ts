import type { ClaudeContentBlock, ClaudeMessageResult } from "#/client/messages.ts"
import { z } from "zod"

import type { ResponseUsage } from "@cantos/core"
import { parseJsonRecord, parseSseStream } from "@cantos/harness-runtime"

/** Incremental stream events yielded live as Anthropic Messages SSE chunks arrive. */
type ClaudeStreamEvent =
	| { type: "text_start"; index: number }
	| { type: "text_delta"; index: number; delta: string }
	| { type: "text_end"; index: number; text: string }
	| { type: "thinking_start"; index: number }
	| { type: "thinking_delta"; index: number; delta: string }
	| { type: "thinking_end"; index: number; thinking: string; signature?: string }
	| { type: "redacted_thinking"; index: number; data: string }

type ActiveBlock =
	| { kind: "text"; text: string }
	| { kind: "thinking"; thinking: string; signature: string }
	| { kind: "redacted_thinking"; data: string }
	| { kind: "tool_use"; id: string; name: string; inputJson: string }

const UsageSchema = z.object({
	input_tokens: z.number().optional(),
	cache_read_input_tokens: z.number().optional(),
	cache_creation_input_tokens: z.number().optional(),
	output_tokens: z.number().optional()
})

type ParsedUsage = z.infer<typeof UsageSchema>

const SseEventSchema = z.looseObject({
	type: z.string().optional(),
	index: z.number().optional(),
	message: z.object({ usage: UsageSchema.optional() }).optional(),
	content_block: z
		.object({
			type: z.string().optional(),
			id: z.string().optional(),
			name: z.string().optional(),
			data: z.string().optional()
		})
		.optional(),
	delta: z
		.object({
			type: z.string().optional(),
			text: z.string().optional(),
			thinking: z.string().optional(),
			signature: z.string().optional(),
			partial_json: z.string().optional()
		})
		.optional(),
	usage: UsageSchema.optional(),
	error: z.object({ type: z.string().optional(), message: z.string().optional() }).optional()
})

type ParsedSsePayload = z.infer<typeof SseEventSchema>

interface UsageCounters {
	input?: number
	cacheRead?: number
	cacheCreation?: number
	output?: number
}

interface StreamAccumulator {
	activeBlocks: Map<number, ActiveBlock>
	completedBlocks: ClaudeContentBlock[]
	counters: UsageCounters
	stopped: boolean
}

function mergeUsage(counters: UsageCounters, usage: ParsedUsage | undefined): void {
	if (usage === undefined) {
		return
	}
	if (usage.input_tokens !== undefined) {
		counters.input = usage.input_tokens
	}
	if (usage.cache_read_input_tokens !== undefined) {
		counters.cacheRead = usage.cache_read_input_tokens
	}
	if (usage.cache_creation_input_tokens !== undefined) {
		counters.cacheCreation = usage.cache_creation_input_tokens
	}
	if (usage.output_tokens !== undefined) {
		counters.output = usage.output_tokens
	}
}

function finalizeUsage(counters: UsageCounters): ResponseUsage {
	const usage: ResponseUsage = {}
	if (counters.input !== undefined || counters.cacheRead !== undefined || counters.cacheCreation !== undefined) {
		usage.input_tokens = (counters.input ?? 0) + (counters.cacheRead ?? 0) + (counters.cacheCreation ?? 0)
	}
	if (counters.cacheRead !== undefined) {
		usage.cached_tokens = counters.cacheRead
	}
	if (counters.output !== undefined) {
		usage.output_tokens = counters.output
	}
	return usage
}

function handleBlockStart(acc: StreamAccumulator, event: ParsedSsePayload): ClaudeStreamEvent | undefined {
	const index = event.index ?? 0
	const block = event.content_block
	if (block?.type === "text") {
		acc.activeBlocks.set(index, { kind: "text", text: "" })
		return { type: "text_start", index }
	}
	if (block?.type === "thinking") {
		acc.activeBlocks.set(index, { kind: "thinking", thinking: "", signature: "" })
		return { type: "thinking_start", index }
	}
	if (block?.type === "redacted_thinking" && typeof block.data === "string") {
		acc.activeBlocks.set(index, { kind: "redacted_thinking", data: block.data })
		return undefined
	}
	if (block?.type === "tool_use") {
		acc.activeBlocks.set(index, {
			kind: "tool_use",
			id: block.id ?? "",
			name: block.name ?? "",
			inputJson: ""
		})
	}
	return undefined
}

function handleBlockDelta(acc: StreamAccumulator, event: ParsedSsePayload): ClaudeStreamEvent | undefined {
	const index = event.index ?? 0
	const active = acc.activeBlocks.get(index)
	const { delta } = event
	if (active === undefined || delta === undefined) {
		return undefined
	}
	if (active.kind === "text" && delta.type === "text_delta" && delta.text !== undefined) {
		active.text += delta.text
		return { type: "text_delta", index, delta: delta.text }
	}
	if (active.kind === "thinking" && delta.type === "thinking_delta" && delta.thinking !== undefined) {
		active.thinking += delta.thinking
		return { type: "thinking_delta", index, delta: delta.thinking }
	}
	if (active.kind === "thinking" && delta.type === "signature_delta" && delta.signature !== undefined) {
		active.signature += delta.signature
		return undefined
	}
	if (active.kind === "tool_use" && delta.type === "input_json_delta" && delta.partial_json !== undefined) {
		active.inputJson += delta.partial_json
	}
	return undefined
}

function handleBlockStop(acc: StreamAccumulator, event: ParsedSsePayload): ClaudeStreamEvent | undefined {
	const index = event.index ?? 0
	const active = acc.activeBlocks.get(index)
	if (active === undefined) {
		return undefined
	}
	acc.activeBlocks.delete(index)
	if (active.kind === "text") {
		acc.completedBlocks.push({ type: "text", text: active.text })
		return { type: "text_end", index, text: active.text }
	}
	if (active.kind === "thinking") {
		const signature = active.signature.length > 0 ? active.signature : undefined
		acc.completedBlocks.push({ type: "thinking", thinking: active.thinking, signature })
		return { type: "thinking_end", index, thinking: active.thinking, signature }
	}
	if (active.kind === "redacted_thinking") {
		acc.completedBlocks.push({ type: "redacted_thinking", data: active.data })
		return { type: "redacted_thinking", index, data: active.data }
	}
	acc.completedBlocks.push({
		type: "tool_use",
		id: active.id,
		name: active.name,
		input: parseJsonRecord(active.inputJson) ?? {}
	})
	return undefined
}

function applyClaudeEvent(
	acc: StreamAccumulator,
	event: ParsedSsePayload,
	meta: { type?: string; rawData: string }
): ClaudeStreamEvent | undefined {
	if (meta.type === "message_start") {
		mergeUsage(acc.counters, event.message?.usage)
		return undefined
	}
	if (meta.type === "content_block_start") {
		return handleBlockStart(acc, event)
	}
	if (meta.type === "content_block_delta") {
		return handleBlockDelta(acc, event)
	}
	if (meta.type === "content_block_stop") {
		return handleBlockStop(acc, event)
	}
	if (meta.type === "message_delta") {
		mergeUsage(acc.counters, event.usage)
		return undefined
	}
	if (meta.type === "message_stop") {
		acc.stopped = true
		return undefined
	}
	if (meta.type === "error") {
		throw new Error(
			`Claude stream error (${event.error?.type ?? "unknown"}): ${event.error?.message ?? meta.rawData}`
		)
	}
	return undefined
}

/**
 * Streams Anthropic Messages SSE frames, yielding live text/thinking events and
 * returning the assembled content blocks and normalized token usage.
 *
 * Rejects truncated streams that hit EOF before `message_stop` so mid-response
 * drops surface as failures rather than silently truncated assistant turns.
 */
async function* consumeClaudeSseStream(
	body: ReadableStream<Uint8Array<ArrayBuffer>>,
	signal?: AbortSignal
): AsyncGenerator<ClaudeStreamEvent, ClaudeMessageResult> {
	const acc: StreamAccumulator = {
		activeBlocks: new Map(),
		completedBlocks: [],
		counters: {},
		stopped: false
	}
	for await (const sse of parseSseStream(body, signal)) {
		if (sse.data === "[DONE]") {
			break
		}
		const event = SseEventSchema.parse(JSON.parse(sse.data))
		const emitted = applyClaudeEvent(acc, event, { type: event.type ?? sse.event, rawData: sse.data })
		if (emitted !== undefined) {
			yield emitted
		}
	}
	if (!acc.stopped) {
		throw new Error("Claude SSE stream ended before message_stop")
	}
	return { content: acc.completedBlocks, usage: finalizeUsage(acc.counters) }
}

export { consumeClaudeSseStream }
export type { ClaudeStreamEvent }
