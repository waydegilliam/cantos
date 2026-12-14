import type { ResolvedClaudeAuth } from "#/client/auth.ts"
import { consumeClaudeSseStream } from "#/client/messages-stream.ts"
import {
	buildSubscriptionMetadata,
	encodeSubscriptionWireBody,
	padForGzip,
	type SystemBlock
} from "#/client/subscription-wire.ts"

import type { ResponseUsage } from "@cantos/core"
import { compressGzip, fetchWithRetry } from "@cantos/harness-runtime"

const DEFAULT_MAX_TOKENS = 128_000
const GZIP_MIN_BODY_BYTES = 4096

type ClaudeEffort = "low" | "medium" | "high" | "max"

interface CacheControlMarker {
	type: "ephemeral"
}

interface ClaudeTextBlock {
	type: "text"
	text: string
	cache_control?: CacheControlMarker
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
	content: string
	is_error?: boolean
	cache_control?: CacheControlMarker
}

type ClaudeContentBlock = ClaudeTextBlock | ClaudeThinkingBlock | ClaudeToolUseBlock | ClaudeToolResultBlock

interface ClaudeMessage {
	role: "user" | "assistant" | "system"
	content: ClaudeContentBlock[]
	output_config?: { effort: ClaudeEffort }
}

interface ClaudeToolDefinition {
	name: string
	description: string
	input_schema: Record<string, unknown>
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
	usage: ResponseUsage
}

interface SendClaudeMessageOptions {
	auth: ResolvedClaudeAuth
	sessionId: string
	model: string
	system: readonly SystemBlock[]
	messages: readonly ClaudeMessage[]
	tools: readonly ClaudeToolDefinition[]
	effort?: ClaudeEffort
	disableThinking?: boolean
	signal?: AbortSignal
	fetchImpl?: typeof fetch
	callbacks?: ClaudeStreamCallbacks
}

function withTrailingCacheControl(messages: readonly ClaudeMessage[]): ClaudeMessage[] {
	if (messages.length === 0) {
		return []
	}
	const out = [...messages]
	const lastIdx = out.length - 1
	const last = out[lastIdx]
	if (last === undefined || last.content.length === 0) {
		return out
	}
	const lastBlockIdx = last.content.length - 1
	const lastBlock = last.content[lastBlockIdx]
	if (lastBlock === undefined || (lastBlock.type !== "text" && lastBlock.type !== "tool_result")) {
		return out
	}
	const updatedBlocks = [...last.content]
	updatedBlocks[lastBlockIdx] = { ...lastBlock, cache_control: { type: "ephemeral" } }
	out[lastIdx] = { ...last, content: updatedBlocks }
	return out
}

function buildRequestBody(options: SendClaudeMessageOptions): {
	body: string | Uint8Array
	extraHeaders: Record<string, string>
} {
	const wireMessages = withTrailingCacheControl(options.messages)
	const payload: Record<string, unknown> & { system: readonly SystemBlock[] } = {
		model: options.model,
		max_tokens: DEFAULT_MAX_TOKENS,
		system: options.system,
		messages: wireMessages,
		tools: options.tools,
		stream: true,
		context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
		output_config: { effort: options.effort ?? "medium" }
	}
	if (options.disableThinking !== true) {
		payload.thinking = { type: "adaptive", display: "omitted" }
	}
	if (options.auth.mode === "subscription") {
		const wireBody = encodeSubscriptionWireBody(payload, wireMessages, {
			sessionId: options.sessionId,
			accountUuid: options.auth.accountUuid
		})
		if (wireBody.length >= GZIP_MIN_BODY_BYTES) {
			return { body: compressGzip(padForGzip(wireBody)), extraHeaders: { "content-encoding": "gzip" } }
		}
		return { body: wireBody, extraHeaders: {} }
	}
	payload.metadata = buildSubscriptionMetadata(options.sessionId, options.auth.accountUuid ?? "")
	return { body: JSON.stringify(payload), extraHeaders: {} }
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
		getRetryAfterMs(headers) {
			const raw = headers.get("retry-after-ms")?.trim()
			const parsed = raw !== undefined && raw.length > 0 ? Number(raw) : Number.NaN
			return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : undefined
		},
		shouldRetry(res) {
			const shouldRetry = res.headers.get("x-should-retry")
			if (shouldRetry === "false") {
				return false
			}
			return shouldRetry === "true" || res.status === 529 ? true : undefined
		},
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
	ClaudeEffort,
	ClaudeMessage,
	ClaudeMessageResult,
	ClaudeStreamCallbacks,
	ClaudeToolDefinition,
	ClaudeToolResultBlock,
	ClaudeToolUseBlock
}
