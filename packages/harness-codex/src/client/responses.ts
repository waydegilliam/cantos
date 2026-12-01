import type { ResolvedCodexAuth } from "#/client/auth.ts"

import type { ResponseUsage } from "@cantos/core"
import { compressZstd, fetchWithRetry, parseSseStream, type RetryPolicy } from "@cantos/harness-runtime"

const CODEX_CLI_VERSION = "0.169.0"
const CODEX_ORIGINATOR = "codex_exec"
const CODEX_USER_AGENT = `${CODEX_ORIGINATOR}/${CODEX_CLI_VERSION} (${process.platform}; ${process.arch}) cantos`
const TURN_STATE_HEADER = "x-codex-turn-state"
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
	const payload: Record<string, unknown> = {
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
	return payload
}

function createEventAccumulator(callbacks?: CodexStreamCallbacks) {
	let responseId: string | undefined
	let turnState: string | undefined
	let outputText = ""
	let reasoningText = ""
	const toolCalls: CodexToolCall[] = []
	const usage: ResponseUsage = {}

	function handleEvent(event: Record<string, unknown>): boolean {
		const type = typeof event.type === "string" ? event.type : ""

		if (type === "response.metadata") {
			const headers = event.headers as Record<string, string> | undefined
			if (headers !== undefined) {
				for (const [key, value] of Object.entries(headers)) {
					if (key.toLowerCase() === TURN_STATE_HEADER) {
						turnState = value
					}
				}
			}
			return false
		}

		if (type === "response.created") {
			const resp = event.response as { id?: string } | undefined
			if (resp?.id !== undefined) {
				responseId = resp.id
			}
			return false
		}

		if (type === "response.output_text.delta" && typeof event.delta === "string") {
			outputText += event.delta
			callbacks?.onTextDelta?.(event.delta)
			return false
		}

		if (type === "response.reasoning_summary_text.delta" && typeof event.delta === "string") {
			reasoningText += event.delta
			callbacks?.onReasoningDelta?.(event.delta)
			return false
		}

		if (type === "response.output_item.done") {
			const item = event.item as Record<string, unknown> | undefined
			let callId = ""
			if (typeof item?.call_id === "string") {
				callId = item.call_id
			} else if (typeof item?.id === "string") {
				callId = item.id
			}
			const name = typeof item?.name === "string" ? item.name : ""
			if (item?.type === "function_call") {
				toolCalls.push({
					kind: "function",
					callId,
					name,
					rawInput: typeof item.arguments === "string" ? item.arguments : "{}"
				})
			} else if (item?.type === "custom_tool_call") {
				toolCalls.push({
					kind: "custom",
					callId,
					name,
					rawInput: typeof item.input === "string" ? item.input : ""
				})
			}
			return false
		}

		if (type === "response.completed") {
			const resp = event.response as
				| {
						id?: string
						usage?: {
							input_tokens?: number
							output_tokens?: number
							input_tokens_details?: { cached_tokens?: number }
						}
				  }
				| undefined
			if (resp?.id !== undefined) {
				responseId = resp.id
			}
			if (resp?.usage !== undefined) {
				usage.input_tokens = resp.usage.input_tokens
				usage.output_tokens = resp.usage.output_tokens
				usage.cached_tokens = resp.usage.input_tokens_details?.cached_tokens
			}
			return true
		}

		if (type === "error" || type === "response.failed") {
			const detail = JSON.stringify(event.error ?? event)
			throw new Error(`Codex Responses stream error: ${detail}`)
		}

		return false
	}

	return {
		handleEvent,
		result(headerTurnState?: string): CodexResponseResult {
			return {
				responseId,
				turnState: turnState ?? headerTurnState,
				outputText,
				reasoningText,
				toolCalls,
				usage
			}
		}
	}
}

function streamViaWebSocket(options: SendCodexResponseOptions): Promise<CodexResponseResult> {
	const wsUrl = `${options.auth.baseUrl.replace(/^http/u, "ws")}/responses`
	const headers: Record<string, string> = {
		...buildCodexHeaders(options),
		"OpenAI-Beta": RESPONSES_WEBSOCKETS_BETA,
		[RESPONSES_LITE_HEADER]: "true"
	}
	const payload = { type: "response.create", ...buildResponsesPayload(options) }
	const acc = createEventAccumulator(options.callbacks)

	return new Promise<CodexResponseResult>((resolve, reject) => {
		// Node 26 native WebSocket supports headers option in constructor init.
		const SocketCtor = WebSocket as unknown as new (
			url: string,
			opts?: { headers?: Record<string, string> }
		) => WebSocket
		const socket = new SocketCtor(wsUrl, { headers })

		const onAbort = () => {
			socket.close()
			reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error("Aborted"))
		}
		options.signal?.addEventListener("abort", onAbort, { once: true })

		const cleanup = () => {
			options.signal?.removeEventListener("abort", onAbort)
		}

		socket.addEventListener("open", () => {
			socket.send(JSON.stringify(payload))
		})

		socket.addEventListener("message", (msg) => {
			try {
				const raw = typeof msg.data === "string" ? msg.data : String(msg.data)
				const parsed = JSON.parse(raw) as Record<string, unknown>
				if (acc.handleEvent(parsed)) {
					cleanup()
					socket.close()
					resolve(acc.result())
				}
			} catch (error) {
				cleanup()
				socket.close()
				reject(error instanceof Error ? error : new Error(String(error)))
			}
		})

		socket.addEventListener("error", () => {
			cleanup()
			reject(new Error("Codex Responses WebSocket transport error"))
		})

		socket.addEventListener("close", () => {
			cleanup()
			resolve(acc.result())
		})
	})
}

/** Sends a Responses API request over HTTPS SSE (with optional zstd compression) or WebSocket. */
async function streamCodexResponse(options: SendCodexResponseOptions): Promise<CodexResponseResult> {
	if (options.transport === "websocket") {
		return streamViaWebSocket(options)
	}

	const url = `${options.auth.baseUrl}/responses`
	const jsonBody = JSON.stringify(buildResponsesPayload(options))
	const useZstd = options.compressBody === true
	const body: string | Uint8Array = useZstd ? compressZstd(jsonBody) : jsonBody
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "text/event-stream",
		...buildCodexHeaders(options),
		...(useZstd ? { "content-encoding": "zstd" } : {})
	}

	const response = await fetchWithRetry({
		url,
		method: "POST",
		headers,
		body,
		signal: options.signal,
		retry: options.retry,
		fetchImpl: options.fetchImpl
	})

	if (response.body === null) {
		throw new Error("Codex Responses HTTP reply had no stream body")
	}

	const headerTurnState = response.headers.get(TURN_STATE_HEADER) ?? undefined
	const acc = createEventAccumulator(options.callbacks)

	for await (const sse of parseSseStream(response.body, options.signal)) {
		if (sse.data === "[DONE]") {
			break
		}
		const parsed = JSON.parse(sse.data) as Record<string, unknown>
		if (acc.handleEvent(parsed)) {
			break
		}
	}

	return acc.result(headerTurnState)
}

export {
	buildCodexHeaders,
	EXCLUDE_HEADER,
	EXCLUDE_STREAM_FIELDS_HEADER,
	RESPONSES_WEBSOCKETS_BETA,
	streamCodexResponse,
	TURN_STATE_HEADER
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
