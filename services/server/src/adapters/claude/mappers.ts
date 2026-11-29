import type { ResponsePart, TerminalRunState, TurnStreamEvent, TurnUsage } from "@cantos/core"

import { asRecord, classifyToolKind } from "#/adapters/helpers.ts"

interface ClaudeStreamCursor {
	seq: number
	partIndex: number
}

function mapStreamDelta(
	message: Record<string, unknown>,
	turnId: string,
	cursor: ClaudeStreamCursor
): TurnStreamEvent[] {
	const inner = asRecord(message.event)
	const delta = inner?.type === "content_block_delta" ? asRecord(inner.delta) : undefined
	if (delta?.type === "text_delta" && typeof delta.text === "string") {
		return [
			{
				eventKind: "part_delta",
				turnId,
				seq: ++cursor.seq,
				index: cursor.partIndex,
				delta: { deltaKind: "text", text: delta.text }
			}
		]
	}
	if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
		return [
			{
				eventKind: "part_delta",
				turnId,
				seq: ++cursor.seq,
				index: cursor.partIndex,
				delta: { deltaKind: "thinking", text: delta.thinking }
			}
		]
	}
	return []
}

function toAssistantPart(block: Record<string, unknown>, partKey: string): ResponsePart | undefined {
	if (block.type === "text" && typeof block.text === "string") {
		return { partKind: "text", partKey, content: block.text }
	}
	if (block.type === "thinking" && typeof block.thinking === "string") {
		return {
			partKind: "thinking",
			partKey,
			content: block.thinking,
			signature: typeof block.signature === "string" ? block.signature : undefined,
			harnessId: "claude"
		}
	}
	if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
		return {
			partKind: "harness-tool-call",
			partKey,
			callId: block.id,
			toolKind: classifyToolKind(block.name, block.input),
			rawName: block.name,
			rawArgs: block.input
		}
	}
	return undefined
}

function mapAssistantBlocks(
	message: Record<string, unknown>,
	turnId: string,
	cursor: ClaudeStreamCursor
): TurnStreamEvent[] {
	const nested = asRecord(message.message)
	const blocks = Array.isArray(nested?.content) ? nested.content : []
	const events: TurnStreamEvent[] = []
	for (const rawBlock of blocks) {
		const block = asRecord(rawBlock)
		const part = block === undefined ? undefined : toAssistantPart(block, `${turnId}:p${cursor.partIndex}`)
		if (part !== undefined) {
			events.push(
				{ eventKind: "part_start", turnId, seq: ++cursor.seq, index: cursor.partIndex, part },
				{ eventKind: "part_end", turnId, seq: ++cursor.seq, index: cursor.partIndex, part }
			)
			cursor.partIndex += 1
		}
	}
	return events
}

function mapUserToolReturns(
	message: Record<string, unknown>,
	turnId: string,
	cursor: ClaudeStreamCursor
): TurnStreamEvent[] {
	const nested = asRecord(message.message)
	const blocks = Array.isArray(nested?.content) ? nested.content : []
	const events: TurnStreamEvent[] = []
	for (const rawBlock of blocks) {
		const block = asRecord(rawBlock)
		if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
			const part: ResponsePart = {
				partKind: "harness-tool-return",
				partKey: `${turnId}:p${cursor.partIndex}`,
				callId: block.tool_use_id,
				content: block.content,
				isError: block.is_error === true
			}
			events.push(
				{ eventKind: "part_start", turnId, seq: ++cursor.seq, index: cursor.partIndex, part },
				{ eventKind: "part_end", turnId, seq: ++cursor.seq, index: cursor.partIndex, part }
			)
			cursor.partIndex += 1
		}
	}
	return events
}

function parseClaudeUsage(message: Record<string, unknown>): TurnUsage | undefined {
	const usage = asRecord(message.usage)
	if (usage === undefined) {
		return undefined
	}
	return {
		inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
		outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
		cacheReadTokens: typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : undefined,
		cacheWriteTokens:
			typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : undefined,
		costUsd: typeof message.total_cost_usd === "number" ? message.total_cost_usd : undefined
	}
}

function resolveResultState(aborted: boolean, isError: boolean): TerminalRunState {
	if (aborted) {
		return "interrupted"
	}
	return isError ? "failed" : "complete"
}

/** Translates a single Claude Agent SDK message into canonical TurnStreamEvents. */
function mapClaudeMessage(options: {
	message: Record<string, unknown>
	turnId: string
	aborted: boolean
	cursor: ClaudeStreamCursor
}): { events: TurnStreamEvent[]; done: boolean } {
	const { message, turnId, aborted, cursor } = options
	switch (message.type) {
		case "stream_event": {
			return { events: mapStreamDelta(message, turnId, cursor), done: false }
		}
		case "assistant": {
			return { events: mapAssistantBlocks(message, turnId, cursor), done: false }
		}
		case "user": {
			return { events: mapUserToolReturns(message, turnId, cursor), done: false }
		}
		case "result": {
			const state = resolveResultState(aborted, message.is_error === true)
			return {
				events: [
					{ eventKind: "turn_finished", turnId, seq: ++cursor.seq, state, usage: parseClaudeUsage(message) }
				],
				done: true
			}
		}
		default: {
			return { events: [], done: false }
		}
	}
}

export { mapClaudeMessage }
export type { ClaudeStreamCursor }
