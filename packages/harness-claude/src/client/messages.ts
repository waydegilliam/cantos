import type { ResolvedClaudeAuth } from "#/client/auth.ts"
import {
	buildSubscriptionMetadata,
	encodeSubscriptionWireBody,
	padForGzip,
	type SystemBlock
} from "#/client/subscription-wire.ts"

import type { ResponseUsage } from "@cantos/core"
import { compressGzip, fetchWithRetry, parseSseStream, type RetryPolicy } from "@cantos/harness-runtime"

const GZIP_MIN_BODY_BYTES = 4096

interface ClaudeTextBlock {
	type: "text"
	text: string
}

interface ClaudeThinkingBlock {
	type: "thinking"
	thinking: string
	signature?: string
}

interface ClaudeToolUseBlock {
	type: "tool_use"
	id: string
	name: string
	input: Record<string, unknown>
}

interface ClaudeToolResultBlock {
	type: "tool_result"
	tool_use_id: string
	content: string | readonly { type: string; [key: string]: unknown }[]
	is_error?: boolean
}

type ClaudeContentBlock = ClaudeTextBlock | ClaudeThinkingBlock | ClaudeToolUseBlock | ClaudeToolResultBlock

interface ClaudeMessage {
	role: "user" | "assistant"
	content: ClaudeContentBlock[]
}

interface ClaudeToolDefinition {
	name: string
	description: string
	input_schema: Record<string, unknown>
	defer_loading?: boolean
}

interface ClaudeStreamCallbacks {
	onTextStart?: (index: number) => void
	onTextDelta?: (index: number, text: string) => void
	onTextEnd?: (index: number, fullText: string) => void
	onThinkingStart?: (index: number) => void
	onThinkingDelta?: (index: number, text: string) => void
	onThinkingEnd?: (index: number, fullThinking: string, signature?: string) => void
}

interface ClaudeMessageResult {
	content: ClaudeContentBlock[]
	stopReason?: string
	usage: ResponseUsage
}

interface SendClaudeMessageOptions {
	auth: ResolvedClaudeAuth
	sessionId: string
	model: string
	maxTokens: number
	system: readonly SystemBlock[]
	messages: readonly ClaudeMessage[]
	tools: readonly ClaudeToolDefinition[]
	thinkingBudget?: number
	effort?: "low" | "medium" | "high" | "max"
	disableThinking?: boolean
	signal?: AbortSignal
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
	callbacks?: ClaudeStreamCallbacks
}

interface ActiveBlock {
	kind: "text" | "thinking" | "tool_use"
	text: string
	signature: string
	toolId: string
	toolName: string
	inputJson: string
}

function buildRequestBody(options: SendClaudeMessageOptions): {
	body: string | Uint8Array
	extraHeaders: Record<string, string>
} {
	const payload: Record<string, unknown> = {
		model: options.model,
		max_tokens: options.maxTokens,
		system: options.system,
		messages: options.messages,
		tools: options.tools,
		stream: true,
		metadata: buildSubscriptionMetadata(options.auth.identity ?? {}, options.sessionId),
		context_management: {
			edits: [{ type: "clear_thinking_20251015", keep: "all" }]
		},
		output_config: {
			effort: options.effort ?? "medium"
		}
	}

	if (options.disableThinking !== true) {
		payload.thinking =
			options.thinkingBudget !== undefined && options.thinkingBudget > 0
				? { type: "enabled", budget_tokens: options.thinkingBudget }
				: { type: "adaptive", display: "omitted" }
	}

	if (options.auth.mode === "subscription") {
		const wireBody = encodeSubscriptionWireBody(
			payload,
			options.messages,
			options.auth.identity ?? {},
			options.sessionId
		)
		if (wireBody.length >= GZIP_MIN_BODY_BYTES) {
			return {
				body: compressGzip(padForGzip(wireBody), 2),
				extraHeaders: { "content-encoding": "gzip" }
			}
		}
		return { body: wireBody, extraHeaders: {} }
	}

	return { body: JSON.stringify(payload), extraHeaders: {} }
}

function parseJsonSafe(raw: string): Record<string, unknown> {
	if (raw.trim().length === 0) {
		return {}
	}
	try {
		const parsed: unknown = JSON.parse(raw)
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {}
	} catch {
		return {}
	}
}

/** Sends a streaming Messages API request and decodes SSE events into content blocks and usage. */
async function streamClaudeMessage(options: SendClaudeMessageOptions): Promise<ClaudeMessageResult> {
	const { body, extraHeaders } = buildRequestBody(options)
	const response = await fetchWithRetry({
		url: options.auth.endpoint,
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			"x-claude-code-session-id": options.sessionId,
			...options.auth.headers,
			...extraHeaders
		},
		body,
		signal: options.signal,
		retry: options.retry,
		fetchImpl: options.fetchImpl
	})

	if (response.body === null) {
		throw new Error("Claude Messages response did not contain a readable stream body")
	}

	const activeBlocks = new Map<number, ActiveBlock>()
	const completedBlocks: ClaudeContentBlock[] = []
	const usage: ResponseUsage = {}
	let stopReason: string | undefined

	for await (const sse of parseSseStream(response.body, options.signal)) {
		if (sse.data === "[DONE]") {
			break
		}
		const event = JSON.parse(sse.data) as Record<string, unknown>
		const type = typeof event.type === "string" ? event.type : sse.event

		if (type === "message_start") {
			const msg = event.message as { usage?: Record<string, number> } | undefined
			if (msg?.usage !== undefined) {
				usage.input_tokens = msg.usage.input_tokens
				usage.cached_tokens = msg.usage.cache_read_input_tokens
			}
		} else if (type === "content_block_start") {
			const idx = Number(event.index ?? 0)
			const block = event.content_block as Record<string, unknown> | undefined
			const blockType = block?.type
			if (blockType === "text") {
				activeBlocks.set(idx, {
					kind: "text",
					text: "",
					signature: "",
					toolId: "",
					toolName: "",
					inputJson: ""
				})
				options.callbacks?.onTextStart?.(idx)
			} else if (blockType === "thinking") {
				activeBlocks.set(idx, {
					kind: "thinking",
					text: "",
					signature: "",
					toolId: "",
					toolName: "",
					inputJson: ""
				})
				options.callbacks?.onThinkingStart?.(idx)
			} else if (blockType === "tool_use") {
				activeBlocks.set(idx, {
					kind: "tool_use",
					text: "",
					signature: "",
					toolId: typeof block?.id === "string" ? block.id : "",
					toolName: typeof block?.name === "string" ? block.name : "",
					inputJson: ""
				})
			}
		} else if (type === "content_block_delta") {
			const idx = Number(event.index ?? 0)
			const delta = event.delta as Record<string, unknown> | undefined
			const active = activeBlocks.get(idx)
			if (active === undefined || delta === undefined) {
				continue
			}
			if (delta.type === "text_delta" && typeof delta.text === "string") {
				active.text += delta.text
				options.callbacks?.onTextDelta?.(idx, delta.text)
			} else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
				active.text += delta.thinking
				options.callbacks?.onThinkingDelta?.(idx, delta.thinking)
			} else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
				active.signature += delta.signature
			} else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
				active.inputJson += delta.partial_json
			}
		} else if (type === "content_block_stop") {
			const idx = Number(event.index ?? 0)
			const active = activeBlocks.get(idx)
			if (active === undefined) {
				continue
			}
			activeBlocks.delete(idx)
			if (active.kind === "text") {
				completedBlocks.push({ type: "text", text: active.text })
				options.callbacks?.onTextEnd?.(idx, active.text)
			} else if (active.kind === "thinking") {
				completedBlocks.push({
					type: "thinking",
					thinking: active.text,
					signature: active.signature.length > 0 ? active.signature : undefined
				})
				options.callbacks?.onThinkingEnd?.(idx, active.text, active.signature || undefined)
			} else {
				completedBlocks.push({
					type: "tool_use",
					id: active.toolId,
					name: active.toolName,
					input: parseJsonSafe(active.inputJson)
				})
			}
		} else if (type === "message_delta") {
			const delta = event.delta as { stop_reason?: string } | undefined
			if (delta?.stop_reason !== undefined) {
				stopReason = delta.stop_reason
			}
			const deltaUsage = event.usage as { output_tokens?: number } | undefined
			if (deltaUsage?.output_tokens !== undefined) {
				usage.output_tokens = deltaUsage.output_tokens
			}
		} else if (type === "error") {
			const err = event.error as { type?: string; message?: string } | undefined
			throw new Error(`Claude stream error (${err?.type ?? "unknown"}): ${err?.message ?? sse.data}`)
		}
	}

	return { content: completedBlocks, stopReason, usage }
}

export { streamClaudeMessage }
export type {
	ClaudeContentBlock,
	ClaudeMessage,
	ClaudeMessageResult,
	ClaudeStreamCallbacks,
	ClaudeTextBlock,
	ClaudeThinkingBlock,
	ClaudeToolDefinition,
	ClaudeToolResultBlock,
	ClaudeToolUseBlock,
	SendClaudeMessageOptions
}
