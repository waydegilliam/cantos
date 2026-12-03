import type { CodexResponseResult, CodexStreamCallbacks, CodexToolCall } from "#/client/responses.ts"
import { z } from "zod"

import type { ResponseUsage } from "@cantos/core"

const TURN_STATE_HEADER = "x-codex-turn-state"

const UsageSchema = z.object({
	input_tokens: z.number().optional(),
	output_tokens: z.number().optional(),
	input_tokens_details: z.object({ cached_tokens: z.number().optional() }).optional()
})

const OutputItemSchema = z.object({
	type: z.string().optional(),
	call_id: z.string().optional(),
	id: z.string().optional(),
	name: z.string().optional(),
	arguments: z.string().optional(),
	input: z.string().optional()
})

const CodexEventSchema = z.looseObject({
	type: z.string().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	delta: z.string().optional(),
	item: OutputItemSchema.optional(),
	response: z.object({ id: z.string().optional(), usage: UsageSchema.optional() }).optional(),
	error: z.unknown().optional()
})

type ParsedCodexEvent = z.infer<typeof CodexEventSchema>

interface CodexAccumulatorState {
	responseId?: string
	turnState?: string
	outputText: string
	reasoningText: string
	toolCalls: CodexToolCall[]
	usage: ResponseUsage
	callbacks?: CodexStreamCallbacks
}

function handleMetadataEvent(state: CodexAccumulatorState, headers: Record<string, string> | undefined): void {
	if (headers === undefined) {
		return
	}
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === TURN_STATE_HEADER) {
			state.turnState = value
		}
	}
}

function handleOutputItemDone(state: CodexAccumulatorState, item: z.infer<typeof OutputItemSchema> | undefined): void {
	if (item === undefined) {
		return
	}
	const callId = item.call_id ?? item.id ?? ""
	const name = item.name ?? ""
	if (item.type === "function_call") {
		state.toolCalls.push({ kind: "function", callId, name, rawInput: item.arguments ?? "{}" })
	} else if (item.type === "custom_tool_call") {
		state.toolCalls.push({ kind: "custom", callId, name, rawInput: item.input ?? "" })
	}
}

function handleCompletedEvent(state: CodexAccumulatorState, event: ParsedCodexEvent): boolean {
	if (event.response?.id !== undefined) {
		state.responseId = event.response.id
	}
	const respUsage = event.response?.usage
	if (respUsage !== undefined) {
		state.usage.input_tokens = respUsage.input_tokens
		state.usage.output_tokens = respUsage.output_tokens
		state.usage.cached_tokens = respUsage.input_tokens_details?.cached_tokens
	}
	return true
}

function applyDeltaEvent(state: CodexAccumulatorState, event: ParsedCodexEvent): boolean {
	if (event.type === "response.output_text.delta" && event.delta !== undefined) {
		state.outputText += event.delta
		state.callbacks?.onTextDelta?.(event.delta)
		return true
	}
	if (event.type === "response.reasoning_summary_text.delta" && event.delta !== undefined) {
		state.reasoningText += event.delta
		state.callbacks?.onReasoningDelta?.(event.delta)
		return true
	}
	return false
}

function applyCodexEvent(state: CodexAccumulatorState, event: ParsedCodexEvent): boolean {
	if (applyDeltaEvent(state, event)) {
		return false
	}
	const { type } = event
	if (type === "response.metadata") {
		handleMetadataEvent(state, event.headers)
	} else if (type === "response.created" && event.response?.id !== undefined) {
		state.responseId = event.response.id
	} else if (type === "response.output_item.done") {
		handleOutputItemDone(state, event.item)
	} else if (type === "response.completed") {
		return handleCompletedEvent(state, event)
	} else if (type === "error" || type === "response.failed") {
		throw new Error(`Codex Responses stream error: ${JSON.stringify(event.error ?? event)}`)
	}
	return false
}

function createEventAccumulator(callbacks?: CodexStreamCallbacks): {
	handleRawJson: (rawJson: string) => boolean
	result: (headerTurnState?: string) => CodexResponseResult
} {
	const state: CodexAccumulatorState = { outputText: "", reasoningText: "", toolCalls: [], usage: {}, callbacks }
	return {
		handleRawJson: (rawJson) => applyCodexEvent(state, CodexEventSchema.parse(JSON.parse(rawJson))),
		result: (headerTurnState) => ({
			responseId: state.responseId,
			turnState: state.turnState ?? headerTurnState,
			outputText: state.outputText,
			reasoningText: state.reasoningText,
			toolCalls: state.toolCalls,
			usage: state.usage
		})
	}
}

export { createEventAccumulator, TURN_STATE_HEADER }
