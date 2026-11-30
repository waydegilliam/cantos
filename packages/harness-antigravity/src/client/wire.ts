import { type AntigravityProfile, buildGenerationConfig, SKIP_SIGNATURE } from "#/profile.ts"

interface GeminiFunctionCall {
	id?: string
	name: string
	args: Record<string, unknown>
}

interface GeminiFunctionResponse {
	id?: string
	name: string
	response: Record<string, unknown>
}

interface GeminiPart {
	text?: string
	thought?: boolean
	functionCall?: GeminiFunctionCall
	functionResponse?: GeminiFunctionResponse
	thoughtSignature?: string
}

interface GeminiContent {
	role: "user" | "model"
	parts: GeminiPart[]
}

interface GeminiUsage {
	promptTokenCount: number
	candidatesTokenCount: number
	cachedContentTokenCount: number
	thoughtsTokenCount: number
	totalTokenCount: number
}

interface AntigravityIds {
	cascade: string
	trajectory: string
}

/** Immutable cache-stable prefix (systemInstruction + tool declarations). */
interface AntigravityPrefix {
	systemInstruction: { role: "user"; parts: [{ text: string }] }
	tools: { functionDeclarations: [Record<string, unknown>] }[]
}

/** Recursively sorts object keys for deterministic, cache-stable Gemini wire JSON. */
function sortKeysDeep(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => sortKeysDeep(item))
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const sorted: Record<string, unknown> = {}
		for (const key of Object.keys(record).toSorted()) {
			if (record[key] !== undefined) {
				sorted[key] = sortKeysDeep(record[key])
			}
		}
		return sorted
	}
	return value
}

function normalizePartForWire(part: GeminiPart, skipSignature: boolean): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	if (part.text !== undefined) {
		out.text = part.text
	}
	if (part.functionCall !== undefined) {
		const fc: Record<string, unknown> = {}
		if (part.functionCall.id !== undefined) {
			fc.id = part.functionCall.id
		}
		fc.name = part.functionCall.name
		fc.args = sortKeysDeep(part.functionCall.args)
		out.functionCall = fc
	}
	if (part.functionResponse !== undefined) {
		const fr: Record<string, unknown> = {}
		if (part.functionResponse.id !== undefined) {
			fr.id = part.functionResponse.id
		}
		fr.name = part.functionResponse.name
		fr.response = sortKeysDeep(part.functionResponse.response)
		out.functionResponse = fr
	}
	if (part.thought !== undefined) {
		out.thought = part.thought
	}
	if (part.thoughtSignature !== undefined) {
		out.thoughtSignature = part.thoughtSignature
	} else if (part.functionCall !== undefined && skipSignature) {
		out.thoughtSignature = SKIP_SIGNATURE
	}
	return out
}

/** Creates the cache-stable systemInstruction + tools prefix. */
function createAntigravityPrefix(
	systemPrompt: string,
	declarations: readonly Record<string, unknown>[]
): AntigravityPrefix {
	return {
		systemInstruction: {
			role: "user",
			parts: [{ text: systemPrompt }]
		},
		tools: declarations.map((decl) => ({ functionDeclarations: [decl] }))
	}
}

interface EncodeGeminiRequestOptions {
	contents: readonly GeminiContent[]
	prefix: AntigravityPrefix
	profile: AntigravityProfile
	ids: AntigravityIds
	step: number
	call: number
	maxOutputTokens?: number
	includeLabels: boolean
}

/** Encodes a deterministic Gemini streamGenerateContent request body matching agy's layout. */
function encodeGeminiRequest(options: EncodeGeminiRequestOptions): string {
	const encodedContents = options.contents.map((content) => ({
		role: content.role,
		parts: content.parts.map((part) => normalizePartForWire(part, options.profile.skipSignature))
	}))

	const body: Record<string, unknown> = {
		contents: encodedContents,
		systemInstruction: options.prefix.systemInstruction,
		tools: options.prefix.tools
	}

	if (options.includeLabels) {
		body.labels = {
			cascade_id: options.ids.cascade,
			client: "antigravity-cli",
			"goog-originating-logical-product-id": "48c6cd67-05ce-4112-a170-ad8e0c7c136c",
			"goog-originating-service-id": "a153-a454-6272",
			last_step_index: String(options.step),
			model_enum: options.profile.modelEnum,
			request_id: `${options.ids.trajectory}-${options.call}`,
			root_cascade_id: options.ids.cascade,
			trajectory_id: options.ids.trajectory,
			used_claude: "false",
			used_claude_conservative: "false",
			used_non_gemini_model: options.profile.gemini ? "false" : "true"
		}
	}

	body.generationConfig = buildGenerationConfig(options.profile, options.maxOutputTokens)
	return JSON.stringify(body)
}

export { createAntigravityPrefix, encodeGeminiRequest, sortKeysDeep }
export type {
	AntigravityIds,
	AntigravityPrefix,
	EncodeGeminiRequestOptions,
	GeminiContent,
	GeminiFunctionCall,
	GeminiFunctionResponse,
	GeminiPart,
	GeminiUsage
}
