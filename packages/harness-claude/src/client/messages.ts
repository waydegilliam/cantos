import type { ResolvedClaudeAuth } from "#/client/auth.ts"
import { type ClaudeStreamEvent, consumeClaudeSseStream } from "#/client/messages-stream.ts"
import {
	buildSubscriptionMetadata,
	encodeSubscriptionWireBody,
	padForGzip,
	type SystemBlock
} from "#/client/subscription-wire.ts"

import type { ModelThinkingLevel, ResponseUsage } from "@cantos/core"
import { compressGzip, fetchWithRetry } from "@cantos/harness-runtime"

const DEFAULT_MAX_TOKENS = 128_000
const GZIP_MIN_BODY_BYTES = 4096

type ClaudeEffort = Exclude<ModelThinkingLevel, "none">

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

interface ClaudeRedactedThinkingBlock {
	type: "redacted_thinking"
	data: string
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

type ClaudeContentBlock =
	| ClaudeTextBlock
	| ClaudeThinkingBlock
	| ClaudeRedactedThinkingBlock
	| ClaudeToolUseBlock
	| ClaudeToolResultBlock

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
}

function isCacheableBlock(block: ClaudeContentBlock): block is ClaudeTextBlock | ClaudeToolResultBlock {
	return block.type === "tool_result" || (block.type === "text" && block.text.length > 0)
}

function withTrailingCacheControl(messages: readonly ClaudeMessage[]): ClaudeMessage[] {
	for (let msgIdx = messages.length - 1; msgIdx >= 0; msgIdx -= 1) {
		const message = messages[msgIdx]
		if (message !== undefined) {
			for (let blockIdx = message.content.length - 1; blockIdx >= 0; blockIdx -= 1) {
				const block = message.content[blockIdx]
				if (block !== undefined && isCacheableBlock(block)) {
					const out = [...messages]
					const updatedBlocks = [...message.content]
					updatedBlocks[blockIdx] = { ...block, cache_control: { type: "ephemeral" } }
					out[msgIdx] = { ...message, content: updatedBlocks }
					return out
				}
			}
		}
	}
	return [...messages]
}

function buildRequestBody(options: SendClaudeMessageOptions): {
	body: string | Uint8Array
	extraHeaders: Record<string, string>
} {
	const wireMessages = withTrailingCacheControl(options.messages)
	const payload: Record<string, unknown> & {
		system: readonly SystemBlock[]
		messages: readonly ClaudeMessage[]
	} = {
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
		const wireBody = encodeSubscriptionWireBody(payload, {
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
 * Sends a streaming Messages API request, yielding live SSE stream events and
 * returning the assembled assistant content blocks and usage.
 *
 * Applies subscription wire encoding (`cch` checksum + random whitespace gzip
 * padding above 4 KiB) when authenticated via OAuth so requests match Claude
 * Code's wire format and avoid subscription-endpoint rejections.
 *
 * @throws {Error} When the response has no readable body, the stream ends prematurely, or retries are exhausted.
 */
async function* streamClaudeMessage(
	options: SendClaudeMessageOptions
): AsyncGenerator<ClaudeStreamEvent, ClaudeMessageResult> {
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
			return raw !== undefined && raw.length > 0 ? Math.round(Number(raw)) : undefined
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
	return yield* consumeClaudeSseStream(response.body, options.signal)
}

export { streamClaudeMessage, withTrailingCacheControl }
export type {
	ClaudeContentBlock,
	ClaudeEffort,
	ClaudeMessage,
	ClaudeMessageResult,
	ClaudeToolDefinition,
	ClaudeToolResultBlock,
	ClaudeToolUseBlock
}
