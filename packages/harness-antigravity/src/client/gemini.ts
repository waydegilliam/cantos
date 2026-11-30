import { fetchWithRetry, parseSseStream, type RetryPolicy } from "@cantos/harness-runtime"

import type { ResolvedAntigravityEndpoint } from "#/client/auth.ts"
import {
	type AntigravityIds,
	type AntigravityPrefix,
	encodeGeminiRequest,
	type GeminiContent,
	type GeminiPart,
	type GeminiUsage
} from "#/client/wire.ts"
import type { AntigravityProfile } from "#/profile.ts"

interface GeminiStreamCallbacks {
	onTextDelta?: (text: string) => void
	onThoughtDelta?: (text: string) => void
}

interface GeminiReply {
	parts: GeminiPart[]
	usage: GeminiUsage
	finishReason?: string
}

interface SendGeminiRequestOptions {
	endpoint: ResolvedAntigravityEndpoint
	contents: readonly GeminiContent[]
	prefix: AntigravityPrefix
	profile: AntigravityProfile
	ids: AntigravityIds
	step: number
	call: number
	maxOutputTokens?: number
	signal?: AbortSignal
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
	callbacks?: GeminiStreamCallbacks
}

function mergeIncomingParts(
	acc: GeminiPart[],
	incoming: readonly GeminiPart[],
	callbacks?: GeminiStreamCallbacks
): void {
	for (const part of incoming) {
		if (part.thought === true && typeof part.text === "string") {
			callbacks?.onThoughtDelta?.(part.text)
			const prev = acc.at(-1)
			if (prev !== undefined && prev.thought === true && prev.functionCall === undefined) {
				prev.text = `${prev.text ?? ""}${part.text}`
				if (part.thoughtSignature !== undefined) {
					prev.thoughtSignature = part.thoughtSignature
				}
			} else {
				acc.push({ ...part })
			}
			continue
		}

		if (typeof part.text === "string" && part.functionCall === undefined) {
			callbacks?.onTextDelta?.(part.text)
			const prev = acc.at(-1)
			if (
				prev !== undefined &&
				prev.thought !== true &&
				prev.text !== undefined &&
				prev.functionCall === undefined
			) {
				prev.text += part.text
				if (part.thoughtSignature !== undefined) {
					prev.thoughtSignature = part.thoughtSignature
				}
			} else {
				acc.push({ ...part })
			}
			continue
		}

		acc.push({ ...part })
	}
}

/** Sends a Gemini streamGenerateContent?alt=sse request and merges streamed parts + usageMetadata. */
async function streamGeminiGenerate(options: SendGeminiRequestOptions): Promise<GeminiReply> {
	const rawRequest = encodeGeminiRequest({
		contents: options.contents,
		prefix: options.prefix,
		profile: options.profile,
		ids: options.ids,
		step: options.step,
		call: options.call,
		maxOutputTokens: options.maxOutputTokens,
		includeLabels: options.endpoint.includeLabels
	})

	let body = rawRequest
	if (options.endpoint.wrapV1Internal) {
		const envelope: Record<string, unknown> = {
			model: options.profile.model,
			request: JSON.parse(rawRequest) as unknown
		}
		if (options.endpoint.managedProject !== undefined) {
			envelope.project = options.endpoint.managedProject
		}
		body = JSON.stringify(envelope)
	}

	const response = await fetchWithRetry({
		url: options.endpoint.url,
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "text/event-stream",
			...options.endpoint.headers
		},
		body,
		signal: options.signal,
		retry: options.retry,
		fetchImpl: options.fetchImpl
	})

	if (response.body === null) {
		throw new Error("Gemini streamGenerateContent response had no readable stream body")
	}

	const parts: GeminiPart[] = []
	const usage: GeminiUsage = {
		promptTokenCount: 0,
		candidatesTokenCount: 0,
		cachedContentTokenCount: 0,
		thoughtsTokenCount: 0,
		totalTokenCount: 0
	}
	let finishReason: string | undefined

	for await (const sse of parseSseStream(response.body, options.signal)) {
		if (sse.data === "[DONE]" || sse.data.trim().length === 0) {
			continue
		}
		const rawChunk = JSON.parse(sse.data) as Record<string, unknown>
		const payload =
			options.endpoint.wrapV1Internal && typeof rawChunk.response === "object" && rawChunk.response !== null
				? (rawChunk.response as Record<string, unknown>)
				: rawChunk

		const candidates = payload.candidates as
			| { content?: { parts?: GeminiPart[] }; finishReason?: string }[]
			| undefined
		const first = candidates?.[0]
		if (first?.content?.parts !== undefined) {
			mergeIncomingParts(parts, first.content.parts, options.callbacks)
		}
		if (first?.finishReason !== undefined) {
			;({ finishReason } = first)
		}

		const meta = payload.usageMetadata as Partial<GeminiUsage> | undefined
		if (meta !== undefined) {
			if (meta.promptTokenCount !== undefined) {
				usage.promptTokenCount = meta.promptTokenCount
			}
			if (meta.candidatesTokenCount !== undefined) {
				usage.candidatesTokenCount = meta.candidatesTokenCount
			}
			if (meta.cachedContentTokenCount !== undefined) {
				usage.cachedContentTokenCount = meta.cachedContentTokenCount
			}
			if (meta.thoughtsTokenCount !== undefined) {
				usage.thoughtsTokenCount = meta.thoughtsTokenCount
			}
			if (meta.totalTokenCount !== undefined) {
				usage.totalTokenCount = meta.totalTokenCount
			}
		}
	}

	return { parts, usage, finishReason }
}

export { streamGeminiGenerate }
export type { GeminiReply, GeminiStreamCallbacks, SendGeminiRequestOptions }
