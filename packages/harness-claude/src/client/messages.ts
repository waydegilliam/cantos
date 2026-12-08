import type { ResolvedClaudeAuth } from "#/client/auth.ts"
import { consumeClaudeSseStream } from "#/client/messages-stream.ts"
import {
	buildSubscriptionMetadata,
	encodeSubscriptionWireBody,
	padForGzip,
	type SystemBlock
} from "#/client/subscription-wire.ts"

import type { ResponseUsage } from "@cantos/core"
import { compressGzip, fetchWithRetry, type RetryPolicy } from "@cantos/harness-runtime"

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
		context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
		output_config: { effort: options.effort ?? "medium" }
	}
	if (options.disableThinking !== true) {
		payload.thinking =
			options.thinkingBudget !== undefined && options.thinkingBudget > 0
				? { type: "enabled", budget_tokens: options.thinkingBudget }
				: { type: "adaptive", display: "omitted" }
	}
	if (options.auth.mode === "subscription") {
		const wireBody = encodeSubscriptionWireBody(payload, options.messages, {
			identity: options.auth.identity ?? {},
			sessionId: options.sessionId
		})
		if (wireBody.length >= GZIP_MIN_BODY_BYTES) {
			return { body: compressGzip(padForGzip(wireBody), 2), extraHeaders: { "content-encoding": "gzip" } }
		}
		return { body: wireBody, extraHeaders: {} }
	}
	return { body: JSON.stringify(payload), extraHeaders: {} }
}

function parseAnthropicRetryAfterMs(headers: Headers): number | undefined {
	const raw = headers.get("retry-after-ms")?.trim()
	if (raw === undefined || raw.length === 0) {
		return undefined
	}
	const parsed = Number(raw)
	return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : undefined
}

function shouldRetryAnthropicResponse(response: Response): boolean | undefined {
	const shouldRetry = response.headers.get("x-should-retry")
	if (shouldRetry === "false") {
		return false
	}
	if (shouldRetry === "true" || response.status === 529) {
		return true
	}
	return undefined
}

/**
 * Sends a streaming Messages API request and decodes SSE events into blocks.
 *
 * Applies subscription wire encoding (`cch` checksum + random whitespace gzip
 * padding above 4 KiB) when authenticated via OAuth so requests match Claude
 * Code's wire format and avoid subscription-endpoint rejections.
 *
 * @throws {Error} When the response has no readable body or retries are exhausted.
 */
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
		getRetryAfterMs: parseAnthropicRetryAfterMs,
		shouldRetry: shouldRetryAnthropicResponse,
		fetchImpl: options.fetchImpl
	})
	if (response.body === null) {
		throw new Error("Claude Messages response did not contain a readable stream body")
	}
	return consumeClaudeSseStream(response.body, { signal: options.signal, callbacks: options.callbacks })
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
