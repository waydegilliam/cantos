import { z } from "zod"

import {
	Conversation,
	ConversationDetail,
	type ModelId,
	Provider,
	ProviderAccount,
	ResponseStreamEvent
} from "@cantos/core"

const OauthStartResult = z.object({
	flowId: z.string(),
	provider: Provider,
	mode: z.enum(["manual_code", "loopback"]),
	authorizeUrl: z.string()
})
type OauthStartResult = z.infer<typeof OauthStartResult>

const OauthStatusResult = z.object({
	flowId: z.string(),
	provider: Provider,
	mode: z.enum(["manual_code", "loopback"]),
	status: z.enum(["pending", "completed", "failed"]),
	account: ProviderAccount.optional(),
	error: z.string().optional()
})
type OauthStatusResult = z.infer<typeof OauthStatusResult>

const AccountsEnvelope = z.object({ accounts: z.array(ProviderAccount) })
const AccountEnvelope = z.object({ account: ProviderAccount })
const ConversationsEnvelope = z.object({ data: z.array(Conversation) })
const DeletedEnvelope = z.object({ deleted: z.boolean() })
const StatusEnvelope = z.object({ status: z.string() })
const FRAME_SEPARATOR = /\r?\n\r?\n/u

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

async function listAccounts(): Promise<ProviderAccount[]> {
	const { accounts } = await jsonRequest("/api/accounts", AccountsEnvelope)
	return accounts
}

async function connectApiKeyAccount(input: {
	provider: Provider
	label: string
	apiKey: string
}): Promise<ProviderAccount> {
	const data = await jsonRequest("/api/accounts/api-key", AccountEnvelope, {
		method: "POST",
		body: JSON.stringify(input)
	})
	return data.account
}

function startOauthAccount(input: { provider: Provider; label?: string }): Promise<OauthStartResult> {
	return jsonRequest("/api/accounts/oauth/start", OauthStartResult, {
		method: "POST",
		body: JSON.stringify(input)
	})
}

async function completeClaudeOauth(input: { flowId: string; code: string; label?: string }): Promise<ProviderAccount> {
	const data = await jsonRequest("/api/accounts/oauth/complete", AccountEnvelope, {
		method: "POST",
		body: JSON.stringify(input)
	})
	return data.account
}

function pollOauthStatus(flowId: string): Promise<OauthStatusResult> {
	return jsonRequest(`/api/accounts/oauth/${encodeURIComponent(flowId)}`, OauthStatusResult)
}

async function deleteAccount(id: string): Promise<void> {
	await jsonRequest(`/api/accounts/${encodeURIComponent(id)}`, DeletedEnvelope, { method: "DELETE" })
}

async function listConversations(): Promise<Conversation[]> {
	const { data } = await jsonRequest("/v1/conversations", ConversationsEnvelope)
	return data
}

function createConversation(input?: {
	title?: string
	default_account_id?: string
	default_model?: ModelId
}): Promise<Conversation> {
	return jsonRequest("/v1/conversations", Conversation, {
		method: "POST",
		body: JSON.stringify(input ?? {})
	})
}

function getConversation(id: string): Promise<ConversationDetail> {
	return jsonRequest(`/v1/conversations/${encodeURIComponent(id)}`, ConversationDetail)
}

async function deleteConversation(id: string): Promise<void> {
	await jsonRequest(`/v1/conversations/${encodeURIComponent(id)}`, DeletedEnvelope, { method: "DELETE" })
}

async function cancelResponse(responseId: string): Promise<void> {
	await jsonRequest(`/v1/responses/${encodeURIComponent(responseId)}/cancel`, StatusEnvelope, { method: "POST" })
}

function emitSseBlock(block: string, onEvent: (event: ResponseStreamEvent) => void): void {
	const dataLine = block.split("\n").find((line) => line.startsWith("data:"))
	if (dataLine === undefined) {
		return
	}
	const raw: unknown = JSON.parse(dataLine.slice(5).trim())
	onEvent(ResponseStreamEvent.parse(raw))
}

/** Streams POST /v1/responses SSE frames for a conversation turn. */
async function streamConversationResponse(
	input: { conversation: string; input: string; account_id: string; model?: ModelId },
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

	let buffer = ""
	await response.body.pipeThrough(new TextDecoderStream()).pipeTo(
		new WritableStream({
			write(chunk) {
				buffer += chunk
				const blocks = buffer.split(FRAME_SEPARATOR)
				buffer = blocks.pop() ?? ""
				for (const block of blocks) {
					emitSseBlock(block, onEvent)
				}
			},
			close() {
				if (buffer.length > 0) {
					emitSseBlock(buffer, onEvent)
				}
			}
		}),
		{ signal }
	)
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
