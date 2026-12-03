import { xxh64 } from "#/client/xxh64.ts"
import { createHash, randomBytes } from "node:crypto"

const CLAUDE_CODE_VERSION = "2.1.325"
const CLAUDE_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const LEGACY_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const BILLING_PREFIX = "x-anthropic-billing-header:"
const CCH_PLACEHOLDER = "cch=00000"
const CCH_SEED = 0x4d_65_92_18_e3_2a_32_68n
const CCH_MASK = 0xf_ff_ffn
const SYSTEM_MARKER = `"system":[{"type":"text","text":"${BILLING_PREFIX}`
const GZIP_PADDING_LENGTHS = 257

/** Identity fields embedded in Claude Code subscription metadata and billing headers. */
interface SubscriptionIdentity {
	installId?: string
	accountUuid?: string
	userId?: string
	version?: string
}

interface SystemBlock {
	type: "text"
	text: string
	cache_control?: { type: "ephemeral"; ttl?: string }
}

interface ClaudeMessageLike {
	role: "user" | "assistant"
	content: string | readonly { readonly type: string; readonly text?: string }[]
}

function sha256Hex(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex")
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function extractFirstUserText(messages: readonly ClaudeMessageLike[]): string {
	const firstUser = messages.find((msg) => msg.role === "user")
	if (firstUser === undefined) {
		return ""
	}
	if (typeof firstUser.content === "string") {
		return firstUser.content
	}
	const textBlock = firstUser.content.find((block) => block.type === "text" && typeof block.text === "string")
	return textBlock?.text ?? ""
}

/**
 * Computes the 3-hex-char prompt fingerprint embedded in the billing header.
 *
 * Samples UTF-16 code units at indices `[4, 7, 20]` of the first user text
 * block (defaulting to `"0"` when shorter) and hashes them with the Claude Code
 * version to match the server-verified `cc_version=<ver>.<fp>` format.
 */
function computeFingerprint(messages: readonly ClaudeMessageLike[], version: string): string {
	const text = extractFirstUserText(messages)
	const units = [4, 7, 20].map((idx) => (idx < text.length ? (text.codePointAt(idx) ?? 48) : 48))
	const selected = String.fromCodePoint(...units)
	return sha256Hex(`59cf53e54c78${selected}${version}`).slice(0, 3)
}

function computeDeviceId(identity: SubscriptionIdentity, sessionId: string): string {
	const install = identity.installId ?? sessionId
	if (identity.accountUuid !== undefined && identity.accountUuid.length > 0) {
		return sha256Hex(`omp-claude-device-id-v2\0${install}\0${identity.accountUuid}`)
	}
	return sha256Hex(`omp-claude-device-id-v1:${install}`)
}

/**
 * Builds the `metadata.user_id` JSON string for Claude Code requests.
 *
 * Derives a deterministic `device_id` from `installId` (and `accountUuid` when
 * present) so Anthropic can correlate session continuity and prompt-cache
 * affinity across multi-round turns.
 */
function buildSubscriptionMetadata(identity: SubscriptionIdentity, sessionId: string): { user_id: string } {
	if (identity.userId !== undefined && identity.userId.length > 0) {
		return { user_id: identity.userId }
	}
	const payload: Record<string, string> = {
		device_id: computeDeviceId(identity, sessionId),
		session_id: sessionId
	}
	if (identity.accountUuid !== undefined) {
		payload.account_uuid = identity.accountUuid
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

function parseSystemBlockEntry(entry: unknown): SystemBlock | undefined {
	if (!isPlainRecord(entry) || entry.type !== "text" || typeof entry.text !== "string") {
		return undefined
	}
	const block: SystemBlock = { type: "text", text: entry.text }
	if (isPlainRecord(entry.cache_control) && entry.cache_control.type === "ephemeral") {
		block.cache_control =
			typeof entry.cache_control.ttl === "string"
				? { type: "ephemeral", ttl: entry.cache_control.ttl }
				: { type: "ephemeral" }
	}
	return block
}

function normalizeSystemBlocks(system: unknown): SystemBlock[] {
	if (typeof system === "string") {
		return system.length > 0 ? [{ type: "text", text: system }] : []
	}
	if (!Array.isArray(system)) {
		return []
	}
	const out: SystemBlock[] = []
	for (const entry of system) {
		const parsed = parseSystemBlockEntry(entry)
		if (parsed !== undefined) {
			out.push(parsed)
		}
	}
	return out
}

function stripExistingHeaderBlocks(blocks: SystemBlock[]): SystemBlock[] {
	const hasGenerated =
		blocks[0]?.text.startsWith(BILLING_PREFIX) === true &&
		(blocks[1]?.text === CLAUDE_IDENTITY || blocks[1]?.text === LEGACY_IDENTITY)
	if (hasGenerated) {
		return blocks.slice(2).filter((block) => block.text.length > 0)
	}
	if (blocks[0]?.text === CLAUDE_IDENTITY || blocks[0]?.text === LEGACY_IDENTITY) {
		return blocks.slice(1).filter((block) => block.text.length > 0)
	}
	return blocks.filter((block) => block.text.length > 0)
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
	request: Record<string, unknown>,
	messages: readonly ClaudeMessageLike[],
	opts: { identity: SubscriptionIdentity; sessionId: string }
): string {
	const version = opts.identity.version ?? CLAUDE_CODE_VERSION
	const filtered = stripExistingHeaderBlocks(normalizeSystemBlocks(request.system))
	const billingText = `${BILLING_PREFIX} cc_version=${version}.${computeFingerprint(messages, version)}; cc_entrypoint=cli; ${CCH_PLACEHOLDER};`
	const hasOneHourTtl = filtered.some((block) => block.cache_control?.ttl === "1h")
	const identityCacheControl = hasOneHourTtl
		? { type: "ephemeral" as const, ttl: "1h" }
		: { type: "ephemeral" as const }

	const payload: Record<string, unknown> = {
		...request,
		system: [
			{ type: "text", text: billingText },
			{ type: "text", text: CLAUDE_IDENTITY, cache_control: identityCacheControl },
			...filtered
		],
		messages,
		stream: true,
		metadata: buildSubscriptionMetadata(opts.identity, opts.sessionId),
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
	const rand = randomBytes(2 + GZIP_PADDING_LENGTHS)
	const length = ((rand[0] ?? 0) | ((rand[1] ?? 0) << 8)) % GZIP_PADDING_LENGTHS
	const base = Buffer.from(body, "utf8")
	const out = new Uint8Array(base.length + 1 + length)
	out.set(base, 0)
	out[base.length] = 0x20
	for (let idx = 0; idx < length; idx += 1) {
		out[base.length + 1 + idx] = ((rand[2 + idx] ?? 0) & 1) === 0 ? 0x20 : 0x09
	}
	return out
}

export {
	buildSubscriptionMetadata,
	canonicalStringify,
	CLAUDE_CODE_VERSION,
	CLAUDE_IDENTITY,
	computeFingerprint,
	encodeSubscriptionWireBody,
	padForGzip
}
export type { ClaudeMessageLike, SubscriptionIdentity, SystemBlock }
