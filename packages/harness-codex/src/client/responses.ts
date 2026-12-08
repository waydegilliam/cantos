import type { ResolvedCodexAuth } from "#/client/auth.ts"
import { createEventAccumulator, TURN_STATE_HEADER } from "#/client/responses-stream.ts"

import type { ResponseUsage } from "@cantos/core"
import { compressZstd, fetchWithRetry, parseSseStream, type RetryPolicy } from "@cantos/harness-runtime"

const CODEX_CLI_VERSION = "0.169.0"
const CODEX_ORIGINATOR = "codex_exec"
const CODEX_USER_AGENT = `${CODEX_ORIGINATOR}/${CODEX_CLI_VERSION} (${process.platform}; ${process.arch}) cantos`
const EXCLUDE_HEADER = "x-codex-exclude"
const EXCLUDED_FIELDS = "tools,usage.attribution"
const EXCLUDE_STREAM_FIELDS_HEADER = "x-codex-exclude-stream-fields"
const EXCLUDED_STREAM_FIELDS = "delta.sequence_number,reasoning.added.encrypted_content"
const RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite"
const RESPONSES_WEBSOCKETS_BETA = "responses_websockets=2026-02-06"

type CodexInputItem =
	| {
			type: "message"
			role: "user" | "assistant" | "developer"
			content: { type: "input_text" | "output_text"; text: string }[]
	  }
	| { type: "function_call"; call_id: string; name: string; arguments: string }
	| { type: "function_call_output"; call_id: string; output: string }
	| { type: "custom_tool_call"; call_id: string; name: string; input: string }
	| { type: "custom_tool_call_output"; call_id: string; output: string }

interface CodexFunctionToolDef {
	type: "function"
	name: string
	description: string
	parameters: Record<string, unknown>
	strict?: boolean
}

interface CodexCustomToolDef {
	type: "custom"
	name: string
	description: string
	format: { type: "grammar"; syntax: "lark"; definition: string }
}

type CodexToolDef = CodexFunctionToolDef | CodexCustomToolDef

interface CodexToolCall {
	kind: "function" | "custom"
	callId: string
	name: string
	rawInput: string
}

interface CodexStreamCallbacks {
	onTextDelta?: (delta: string) => void
	onReasoningDelta?: (delta: string) => void
}

interface CodexResponseResult {
	responseId?: string
	turnState?: string
	outputText: string
	reasoningText: string
	toolCalls: CodexToolCall[]
	usage: ResponseUsage
}

interface SendCodexResponseOptions {
	auth: ResolvedCodexAuth
	transport?: "http" | "websocket"
	sessionId: string
	threadId: string
	turnState?: string
	model: string
	instructions: string
	input: readonly CodexInputItem[]
	tools: readonly CodexToolDef[]
	reasoningEffort?: string
	compressBody?: boolean
	signal?: AbortSignal
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
	callbacks?: CodexStreamCallbacks
}

/**
 * Builds the Codex CLI HTTP/WebSocket request headers for a Responses turn.
 *
 * Attaches `originator`, `version`, `session-id`, `thread-id`, exclusion
 * headers, and optional `ChatGPT-Account-ID` / `x-codex-turn-state` so the
 * backend routes the turn with sticky cache affinity.
 */
function buildCodexHeaders(options: SendCodexResponseOptions): Record<string, string> {
	const headers: Record<string, string> = {
		authorization: `Bearer ${options.auth.bearer}`,
		originator: CODEX_ORIGINATOR,
		version: CODEX_CLI_VERSION,
		"user-agent": CODEX_USER_AGENT,
		"session-id": options.sessionId,
		"thread-id": options.threadId,
		"x-client-request-id": options.threadId,
		[EXCLUDE_HEADER]: EXCLUDED_FIELDS,
		[EXCLUDE_STREAM_FIELDS_HEADER]: EXCLUDED_STREAM_FIELDS
	}
	if (options.auth.accountId !== undefined) {
		headers["ChatGPT-Account-ID"] = options.auth.accountId
	}
	if (options.auth.fedramp === true) {
		headers["X-OpenAI-Fedramp"] = "true"
	}
	if (options.turnState !== undefined) {
		headers[TURN_STATE_HEADER] = options.turnState
	}
	return headers
}

function buildResponsesPayload(options: SendCodexResponseOptions): Record<string, unknown> {
	return {
		model: options.model,
		instructions: options.instructions,
		input: options.input,
		tools: options.tools,
		tool_choice: "auto",
		parallel_tool_calls: true,
		prompt_cache_key: options.sessionId,
		include: ["reasoning.encrypted_content"],
		reasoning:
			options.reasoningEffort === undefined
				? { summary: "auto" }
				: { effort: options.reasoningEffort, summary: "auto" },
		store: false,
		stream: true
	}
}

function openNodeWebSocket(url: string, headers: Record<string, string>): WebSocket {
	// Node 26 native WebSocket accepts `{ headers }` as its second argument at runtime.
	const result: unknown = Reflect.construct(WebSocket, [url, { headers }])
	if (!(result instanceof WebSocket)) {
		throw new TypeError("Failed to construct WebSocket")
	}
	return result
}

function wireWebSocketLifecycle(
	socket: WebSocket,
	ctx: {
		payload: Record<string, unknown>
		acc: ReturnType<typeof createEventAccumulator>
		signal?: AbortSignal
		resolve: (value: CodexResponseResult) => void
		reject: (error: Error) => void
	}
): void {
	const onAbort = () => {
		socket.close()
		ctx.reject(ctx.signal?.reason instanceof Error ? ctx.signal.reason : new Error("Aborted"))
	}
	ctx.signal?.addEventListener("abort", onAbort, { once: true })
	const settle = (finish: () => void) => {
		ctx.signal?.removeEventListener("abort", onAbort)
		finish()
	}

	socket.addEventListener("open", () => socket.send(JSON.stringify(ctx.payload)))
	socket.addEventListener("message", (msg) => {
		try {
			const raw = typeof msg.data === "string" ? msg.data : String(msg.data)
			if (ctx.acc.handleRawJson(raw)) {
				socket.close()
				settle(() => ctx.resolve(ctx.acc.result()))
			}
		} catch (error) {
			socket.close()
			settle(() => ctx.reject(error instanceof Error ? error : new Error(String(error))))
		}
	})
	socket.addEventListener("error", () =>
		settle(() => ctx.reject(new Error("Codex Responses WebSocket transport error")))
	)
	socket.addEventListener("close", () => settle(() => ctx.resolve(ctx.acc.result())))
}

function streamViaWebSocket(options: SendCodexResponseOptions): Promise<CodexResponseResult> {
	if (options.signal?.aborted === true) {
		return Promise.reject(options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted"))
	}
	const wsUrl = `${options.auth.baseUrl.replace(/^http/u, "ws")}/responses`
	const headers: Record<string, string> = {
		...buildCodexHeaders(options),
		"OpenAI-Beta": RESPONSES_WEBSOCKETS_BETA,
		[RESPONSES_LITE_HEADER]: "true"
	}
	const payload = { type: "response.create", ...buildResponsesPayload(options) }
	const acc = createEventAccumulator(options.callbacks)

	return new Promise<CodexResponseResult>((resolve, reject) => {
		const socket = openNodeWebSocket(wsUrl, headers)
		wireWebSocketLifecycle(socket, { payload, acc, signal: options.signal, resolve, reject })
	})
}

async function consumeCodexSse(
	body: ReadableStream<Uint8Array<ArrayBuffer>>,
	opts: { headerTurnState?: string; signal?: AbortSignal; callbacks?: CodexStreamCallbacks }
): Promise<CodexResponseResult> {
	const acc = createEventAccumulator(opts.callbacks)
	for await (const sse of parseSseStream(body, opts.signal)) {
		if (sse.data === "[DONE]" || acc.handleRawJson(sse.data)) {
			break
		}
	}
	return acc.result(opts.headerTurnState)
}

/**
 * Sends a Codex Responses API request over HTTPS SSE or WebSocket.
 *
 * Supports optional zstd request-body compression on HTTP and accumulates text,
 * reasoning, tool calls, usage, and `x-codex-turn-state` across the stream.
 *
 * @throws {Error} When the HTTP reply has no stream body or the WebSocket errors.
 */
async function streamCodexResponse(options: SendCodexResponseOptions): Promise<CodexResponseResult> {
	if (options.transport === "websocket") {
		return streamViaWebSocket(options)
	}
	const jsonBody = JSON.stringify(buildResponsesPayload(options))
	const useZstd = options.compressBody === true
	const response = await fetchWithRetry({
		url: `${options.auth.baseUrl}/responses`,
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "text/event-stream",
			...buildCodexHeaders(options),
			...(useZstd ? { "content-encoding": "zstd" } : {})
		},
		body: useZstd ? compressZstd(jsonBody) : jsonBody,
		signal: options.signal,
		retry: options.retry,
		fetchImpl: options.fetchImpl
	})
	if (response.body === null) {
		throw new Error("Codex Responses HTTP reply had no stream body")
	}
	return consumeCodexSse(response.body, {
		headerTurnState: response.headers.get(TURN_STATE_HEADER) ?? undefined,
		signal: options.signal,
		callbacks: options.callbacks
	})
}

export { TURN_STATE_HEADER } from "#/client/responses-stream.ts"
export {
	buildCodexHeaders,
	CODEX_CLI_VERSION,
	EXCLUDE_HEADER,
	EXCLUDE_STREAM_FIELDS_HEADER,
	RESPONSES_WEBSOCKETS_BETA,
	streamCodexResponse
}
export type {
	CodexCustomToolDef,
	CodexFunctionToolDef,
	CodexInputItem,
	CodexResponseResult,
	CodexStreamCallbacks,
	CodexToolCall,
	CodexToolDef,
	SendCodexResponseOptions
}
