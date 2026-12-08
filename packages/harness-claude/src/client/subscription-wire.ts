import { xxh64 } from "#/client/xxh64.ts"
import { hash, randomBytes, randomInt } from "node:crypto"

import { isPlainRecord } from "@cantos/harness-runtime"

const CLAUDE_CODE_VERSION = "2.1.325"
const CLAUDE_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const BILLING_PREFIX = "x-anthropic-billing-header:"
const CCH_PLACEHOLDER = "cch=00000"
const CCH_SEED = 0x4d_65_92_18_e3_2a_32_68n
const CCH_MASK = 0xf_ff_ffn
const SYSTEM_MARKER = `"system":[{"type":"text","text":"${BILLING_PREFIX}`
const GZIP_PADDING_LENGTHS = 257

interface SystemBlock {
	type: "text"
	text: string
	cache_control?: { type: "ephemeral" }
}

interface ClaudeMessageLike {
	role: "user" | "assistant"
	content: readonly { readonly type: string; readonly text?: string }[]
}

function extractFirstUserText(messages: readonly ClaudeMessageLike[]): string {
	const firstUser = messages.find((msg) => msg.role === "user")
	const textBlock = firstUser?.content.find((block) => block.type === "text" && typeof block.text === "string")
	return textBlock?.text ?? ""
}

function computeFingerprint(messages: readonly ClaudeMessageLike[]): string {
	const text = extractFirstUserText(messages)
	const units = [4, 7, 20].map((idx) => (idx < text.length ? (text.codePointAt(idx) ?? 48) : 48))
	const selected = String.fromCodePoint(...units)
	return hash("sha256", `59cf53e54c78${selected}${CLAUDE_CODE_VERSION}`, "hex").slice(0, 3)
}

function computeDeviceId(sessionId: string, accountUuid?: string): string {
	if (accountUuid !== undefined && accountUuid.length > 0) {
		return hash("sha256", `omp-claude-device-id-v2\0${sessionId}\0${accountUuid}`, "hex")
	}
	return hash("sha256", `omp-claude-device-id-v1:${sessionId}`, "hex")
}

/**
 * Builds the `metadata.user_id` JSON string for Claude Code requests.
 *
 * Derives a deterministic `device_id` from `sessionId` (and `accountUuid` when
 * present) so Anthropic can correlate session continuity and prompt-cache
 * affinity across multi-round turns.
 */
function buildSubscriptionMetadata(sessionId: string, accountUuid?: string): { user_id: string } {
	const payload: Record<string, string> = {
		device_id: computeDeviceId(sessionId, accountUuid),
		session_id: sessionId
	}
	if (accountUuid !== undefined) {
		payload.account_uuid = accountUuid
	}
	return { user_id: JSON.stringify(payload) }
}

/**
 * Serializes a JSON value with `type` and `text` keys hoisted first.
 *
 * The `cch` XXH64 checksum is computed over the exact serialized wire string,
 * so key order must match Claude Code's serializer or subscription validation
 * will compute a different hash.
 */
function canonicalStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
	}
	if (isPlainRecord(value)) {
		const keys = Object.keys(value).filter((key) => value[key] !== undefined)
		const ordered = [
			...["type", "text"].filter((priority) => keys.includes(priority)),
			...keys.filter((key) => key !== "type" && key !== "text")
		]
		const entries = ordered.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`)
		return `{${entries.join(",")}}`
	}
	return JSON.stringify(value)
}

function stripLeadingIdentity(blocks: readonly SystemBlock[]): SystemBlock[] {
	const start = blocks[0]?.text === CLAUDE_IDENTITY ? 1 : 0
	return blocks.slice(start).filter((block) => block.text.length > 0)
}

function patchCchChecksum(serialized: string): string {
	const markerIndex = serialized.indexOf(SYSTEM_MARKER)
	if (markerIndex === -1) {
		return serialized
	}
	const searchStart = markerIndex + SYSTEM_MARKER.length
	const placeholderOffset = serialized.slice(searchStart, searchStart + 180).indexOf(CCH_PLACEHOLDER)
	if (placeholderOffset === -1) {
		return serialized
	}
	const checksum = (xxh64(Buffer.from(serialized, "utf8"), CCH_SEED) & CCH_MASK).toString(16).padStart(5, "0")
	const patchStart = searchStart + placeholderOffset + 4
	return `${serialized.slice(0, patchStart)}${checksum}${serialized.slice(patchStart + 5)}`
}

/**
 * Encodes a Messages API payload for the Claude Code subscription wire.
 *
 * Prepends the `x-anthropic-billing-header` and Claude identity system blocks,
 * serializes canonically, and patches the 5-hex-char `cch=` XXH64 checksum so
 * Anthropic's subscription endpoint accepts OAuth-authenticated requests.
 */
function encodeSubscriptionWireBody(
	request: Record<string, unknown> & { system: readonly SystemBlock[] },
	messages: readonly ClaudeMessageLike[],
	opts: { sessionId: string; accountUuid?: string }
): string {
	const filtered = stripLeadingIdentity(request.system)
	const billingText = `${BILLING_PREFIX} cc_version=${CLAUDE_CODE_VERSION}.${computeFingerprint(messages)}; cc_entrypoint=cli; ${CCH_PLACEHOLDER};`
	const payload: Record<string, unknown> = {
		...request,
		system: [
			{ type: "text", text: billingText },
			{ type: "text", text: CLAUDE_IDENTITY, cache_control: { type: "ephemeral" as const } },
			...filtered
		],
		messages,
		stream: true,
		metadata: buildSubscriptionMetadata(opts.sessionId, opts.accountUuid),
		tools: request.tools ?? []
	}
	return patchCchChecksum(canonicalStringify(payload))
}

/**
 * Appends 1–257 bytes of random ASCII whitespace before gzip compression.
 *
 * Matches Claude Code's BREACH-style length-obfuscation padding on compressed
 * subscription payloads without altering JSON semantics.
 */
function padForGzip(body: string): Uint8Array {
	const length = randomInt(GZIP_PADDING_LENGTHS)
	const rand = randomBytes(length)
	const base = Buffer.from(body, "utf8")
	const out = new Uint8Array(base.length + 1 + length)
	out.set(base, 0)
	out[base.length] = 0x20
	for (let idx = 0; idx < length; idx += 1) {
		out[base.length + 1 + idx] = ((rand[idx] ?? 0) & 1) === 0 ? 0x20 : 0x09
	}
	return out
}

export {
	buildSubscriptionMetadata,
	canonicalStringify,
	CLAUDE_CODE_VERSION,
	CLAUDE_IDENTITY,
	encodeSubscriptionWireBody,
	padForGzip
}
export type { SystemBlock }
