import type { ClaudeContentBlock, ClaudeMessageResult, ClaudeStreamCallbacks } from "#/client/messages.ts"
import { z } from "zod"

import type { ResponseUsage } from "@cantos/core"
import { parseSseStream } from "@cantos/harness-runtime"

interface ActiveBlock {
	kind: "text" | "thinking" | "tool_use"
	text: string
	signature: string
	toolId: string
	toolName: string
	inputJson: string
}

const UsageSchema = z.object({
	input_tokens: z.number().optional(),
	cache_read_input_tokens: z.number().optional()
})

const SseEventSchema = z.looseObject({
	type: z.string().optional(),
	index: z.number().optional(),
	message: z.object({ usage: UsageSchema.optional() }).optional(),
	content_block: z
		.object({ type: z.string().optional(), id: z.string().optional(), name: z.string().optional() })
		.optional(),
	delta: z
		.object({
			type: z.string().optional(),
			text: z.string().optional(),
			thinking: z.string().optional(),
			signature: z.string().optional(),
			partial_json: z.string().optional(),
			stop_reason: z.string().optional()
		})
		.optional(),
	usage: z.object({ output_tokens: z.number().optional() }).optional(),
	error: z.object({ type: z.string().optional(), message: z.string().optional() }).optional()
})

type ParsedSsePayload = z.infer<typeof SseEventSchema>

const JsonRecordSchema = z.record(z.string(), z.unknown())

function parseJsonSafe(raw: string): Record<string, unknown> {
	if (raw.trim().length === 0) {
		return {}
	}
	try {
		const parsed = JsonRecordSchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : {}
	} catch {
		return {}
	}
}

interface StreamAccumulator {
	activeBlocks: Map<number, ActiveBlock>
	completedBlocks: ClaudeContentBlock[]
	usage: ResponseUsage
	stopReason?: string
	callbacks?: ClaudeStreamCallbacks
}

function handleBlockStart(acc: StreamAccumulator, event: ParsedSsePayload): void {
	const idx = event.index ?? 0
	const blockType = event.content_block?.type
	if (blockType === "text") {
		acc.activeBlocks.set(idx, { kind: "text", text: "", signature: "", toolId: "", toolName: "", inputJson: "" })
		acc.callbacks?.onTextStart?.(idx)
	} else if (blockType === "thinking") {
		acc.activeBlocks.set(idx, {
			kind: "thinking",
			text: "",
			signature: "",
			toolId: "",
			toolName: "",
			inputJson: ""
		})
		acc.callbacks?.onThinkingStart?.(idx)
	} else if (blockType === "tool_use") {
		acc.activeBlocks.set(idx, {
			kind: "tool_use",
			text: "",
			signature: "",
			toolId: event.content_block?.id ?? "",
			toolName: event.content_block?.name ?? "",
			inputJson: ""
		})
	}
}

function applyDeltaToBlock(
	acc: StreamAccumulator,
	ctx: { idx: number; active: ActiveBlock },
	delta: NonNullable<ParsedSsePayload["delta"]>
): void {
	if (delta.type === "text_delta" && delta.text !== undefined) {
		ctx.active.text += delta.text
		acc.callbacks?.onTextDelta?.(ctx.idx, delta.text)
	} else if (delta.type === "thinking_delta" && delta.thinking !== undefined) {
		ctx.active.text += delta.thinking
		acc.callbacks?.onThinkingDelta?.(ctx.idx, delta.thinking)
	} else if (delta.type === "signature_delta" && delta.signature !== undefined) {
		ctx.active.signature += delta.signature
	} else if (delta.type === "input_json_delta" && delta.partial_json !== undefined) {
		ctx.active.inputJson += delta.partial_json
	}
}

function handleBlockDelta(acc: StreamAccumulator, event: ParsedSsePayload): void {
	const idx = event.index ?? 0
	const active = acc.activeBlocks.get(idx)
	if (active !== undefined && event.delta !== undefined) {
		applyDeltaToBlock(acc, { idx, active }, event.delta)
	}
}

function finalizeBlock(acc: StreamAccumulator, idx: number, active: ActiveBlock): void {
	if (active.kind === "text") {
		acc.completedBlocks.push({ type: "text", text: active.text })
		acc.callbacks?.onTextEnd?.(idx, active.text)
	} else if (active.kind === "thinking") {
		const sig = active.signature.length > 0 ? active.signature : undefined
		acc.completedBlocks.push({ type: "thinking", thinking: active.text, signature: sig })
		acc.callbacks?.onThinkingEnd?.(idx, active.text, sig)
	} else {
		acc.completedBlocks.push({
			type: "tool_use",
			id: active.toolId,
			name: active.toolName,
			input: parseJsonSafe(active.inputJson)
		})
	}
}

function handleBlockStop(acc: StreamAccumulator, event: ParsedSsePayload): void {
	const idx = event.index ?? 0
	const active = acc.activeBlocks.get(idx)
	if (active !== undefined) {
		acc.activeBlocks.delete(idx)
		finalizeBlock(acc, idx, active)
	}
}

function applyClaudeEvent(
	acc: StreamAccumulator,
	event: ParsedSsePayload,
	meta: { type?: string; rawData: string }
): void {
	if (meta.type === "message_start" && event.message?.usage !== undefined) {
		acc.usage.input_tokens = event.message.usage.input_tokens
		acc.usage.cached_tokens = event.message.usage.cache_read_input_tokens
	} else if (meta.type === "content_block_start") {
		handleBlockStart(acc, event)
	} else if (meta.type === "content_block_delta") {
		handleBlockDelta(acc, event)
	} else if (meta.type === "content_block_stop") {
		handleBlockStop(acc, event)
	} else if (meta.type === "message_delta") {
		acc.stopReason = event.delta?.stop_reason ?? acc.stopReason
		acc.usage.output_tokens = event.usage?.output_tokens ?? acc.usage.output_tokens
	} else if (meta.type === "error") {
		throw new Error(
			`Claude stream error (${event.error?.type ?? "unknown"}): ${event.error?.message ?? meta.rawData}`
		)
	}
}

async function consumeClaudeSseStream(
	body: ReadableStream<Uint8Array>,
	opts: { signal?: AbortSignal; callbacks?: ClaudeStreamCallbacks }
): Promise<ClaudeMessageResult> {
	const acc: StreamAccumulator = {
		activeBlocks: new Map(),
		completedBlocks: [],
		usage: {},
		callbacks: opts.callbacks
	}
	for await (const sse of parseSseStream(body, opts.signal)) {
		if (sse.data === "[DONE]") {
			break
		}
		const event = SseEventSchema.parse(JSON.parse(sse.data))
		applyClaudeEvent(acc, event, { type: event.type ?? sse.event, rawData: sse.data })
	}
	return { content: acc.completedBlocks, stopReason: acc.stopReason, usage: acc.usage }
}

export { consumeClaudeSseStream }
