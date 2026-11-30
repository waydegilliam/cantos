import { z } from "zod"

import {
	AccountSummarySchema,
	ConversationDetailSchema,
	ConversationSchema,
	type AccountSummary,
	type Conversation,
	type ConversationDetail,
	type ProviderKind,
	ResponseStreamEventSchema,
	type ResponseStreamEvent
} from "@cantos/core"

const OauthStartResultSchema = z.object({
	flowId: z.string(),
	provider: z.enum(["claude", "codex"]),
	mode: z.enum(["manual_code", "loopback"]),
	authorizeUrl: z.string()
})
type OauthStartResult = z.infer<typeof OauthStartResultSchema>

const OauthStatusResultSchema = z.object({
	flowId: z.string(),
	provider: z.enum(["claude", "codex"]),
	mode: z.enum(["manual_code", "loopback"]),
	status: z.enum(["pending", "completed", "failed"]),
	account: AccountSummarySchema.optional(),
	error: z.string().optional()
})
type OauthStatusResult = z.infer<typeof OauthStatusResultSchema>

async function jsonRequest<TValue>(url: string, schema: z.ZodType<TValue>, init?: RequestInit): Promise<TValue> {
	const headers = new Headers(init?.headers)
	if (!headers.has("content-type")) {
		headers.set("content-type", "application/json")
	}
	const response = await fetch(url, { ...init, headers })
	if (!response.ok) {
		const text = await response.text().catch(() => response.statusText)
		throw new Error(text || `HTTP ${response.status}`)
	}
	return schema.parse(await response.json())
}

async function listAccounts(): Promise<AccountSummary[]> {
	const data = await jsonRequest("/api/accounts", z.object({ accounts: z.array(AccountSummarySchema) }))
	return data.accounts
}

async function connectApiKeyAccount(input: {
	provider: ProviderKind
	label: string
	apiKey: string
}): Promise<AccountSummary> {
	const data = await jsonRequest("/api/accounts/api-key", z.object({ account: AccountSummarySchema }), {
		method: "POST",
		body: JSON.stringify(input)
	})
	return data.account
}

function startOauthAccount(input: { provider: ProviderKind; label?: string }): Promise<OauthStartResult> {
	return jsonRequest("/api/accounts/oauth/start", OauthStartResultSchema, {
		method: "POST",
		body: JSON.stringify(input)
	})
}

async function completeClaudeOauth(input: { flowId: string; code: string; label?: string }): Promise<AccountSummary> {
	const data = await jsonRequest("/api/accounts/oauth/complete", z.object({ account: AccountSummarySchema }), {
		method: "POST",
		body: JSON.stringify(input)
	})
	return data.account
}

function pollOauthStatus(flowId: string): Promise<OauthStatusResult> {
	return jsonRequest(`/api/accounts/oauth/${encodeURIComponent(flowId)}`, OauthStatusResultSchema)
}

async function deleteAccount(id: string): Promise<void> {
	await jsonRequest(`/api/accounts/${encodeURIComponent(id)}`, z.object({ deleted: z.boolean() }), {
		method: "DELETE"
	})
}

async function listConversations(): Promise<Conversation[]> {
	const data = await jsonRequest("/v1/conversations", z.object({ data: z.array(ConversationSchema) }))
	return data.data
}

function createConversation(input?: {
	title?: string
	default_account_id?: string
	default_model?: string
}): Promise<Conversation> {
	return jsonRequest("/v1/conversations", ConversationSchema, {
		method: "POST",
		body: JSON.stringify(input ?? {})
	})
}

function getConversation(id: string): Promise<ConversationDetail> {
	return jsonRequest(`/v1/conversations/${encodeURIComponent(id)}`, ConversationDetailSchema)
}

async function deleteConversation(id: string): Promise<void> {
	await jsonRequest(`/v1/conversations/${encodeURIComponent(id)}`, z.object({ deleted: z.boolean() }), {
		method: "DELETE"
	})
}

async function cancelResponse(responseId: string): Promise<void> {
	await jsonRequest(`/v1/responses/${encodeURIComponent(responseId)}/cancel`, z.object({ status: z.string() }), {
		method: "POST"
	})
}

function parseDataLine(dataLine: string): ResponseStreamEvent {
	const raw: unknown = JSON.parse(dataLine.slice(5).trim())
	return ResponseStreamEventSchema.parse(raw)
}

function extractSseFrames(buffer: string): { frames: ResponseStreamEvent[]; remainder: string } {
	const blocks = buffer.split("\n\n")
	const remainder = blocks.pop() ?? ""
	const frames: ResponseStreamEvent[] = []
	for (const block of blocks) {
		const dataLine = block.split("\n").find((line) => line.startsWith("data:"))
		if (dataLine !== undefined) {
			frames.push(parseDataLine(dataLine))
		}
	}
	return { frames, remainder }
}

interface SsePumpState {
	reader: ReadableStreamDefaultReader<Uint8Array>
	onEvent: (event: ResponseStreamEvent) => void
	decoder: TextDecoder
	buffer: string
}

async function pumpSseReader(state: SsePumpState): Promise<void> {
	const chunk = await state.reader.read()
	if (chunk.done) {
		return
	}
	const nextBuffer = `${state.buffer}${state.decoder.decode(chunk.value, { stream: true })}`
	const parsed = extractSseFrames(nextBuffer)
	for (const frame of parsed.frames) {
		state.onEvent(frame)
	}
	await pumpSseReader({ ...state, buffer: parsed.remainder })
}

/** Streams POST /v1/responses SSE frames for a conversation turn. */
async function streamConversationResponse(
	input: { conversation: string; input: string; account_id: string; model?: string },
	onEvent: (event: ResponseStreamEvent) => void,
	signal?: AbortSignal
): Promise<void> {
	const response = await fetch("/v1/responses", {
		method: "POST",
		headers: { "content-type": "application/json", accept: "text/event-stream" },
		body: JSON.stringify(input),
		signal
	})
	if (!response.ok || response.body === null) {
		const detail = await response.text().catch(() => response.statusText)
		throw new Error(detail || `HTTP ${response.status}`)
	}
	const reader = response.body.getReader()
	try {
		await pumpSseReader({ reader, onEvent, decoder: new TextDecoder(), buffer: "" })
	} finally {
		reader.releaseLock()
	}
}

export {
	cancelResponse,
	completeClaudeOauth,
	connectApiKeyAccount,
	createConversation,
	deleteAccount,
	deleteConversation,
	getConversation,
	listAccounts,
	listConversations,
	pollOauthStatus,
	startOauthAccount,
	streamConversationResponse
}
export type { OauthStartResult, OauthStatusResult }
