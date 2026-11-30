import { createHash, randomBytes } from "node:crypto"

import { xxh64 } from "#/client/xxh64.ts"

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

/** Computes the 3-hex-char fingerprint from UTF-16 code units at indices [4, 7, 20] of the first user text block. */
function computeFingerprint(messages: readonly ClaudeMessageLike[], version: string): string {
	const firstUser = messages.find((msg) => msg.role === "user")
	let text = ""
	if (firstUser !== undefined) {
		if (typeof firstUser.content === "string") {
			text = firstUser.content
		} else {
			const textBlock = firstUser.content.find((block) => block.type === "text" && typeof block.text === "string")
			text = typeof textBlock?.text === "string" ? textBlock.text : ""
		}
	}
	const units = [4, 7, 20].map((idx) => (idx < text.length ? (text.codePointAt(idx) ?? 48) : 48))
	const selected = String.fromCodePoint(...units)
	const seed = `59cf53e54c78${selected}${version}`
	return sha256Hex(seed).slice(0, 3)
}

function computeDeviceId(identity: SubscriptionIdentity, sessionId: string): string {
	const install = identity.installId ?? sessionId
	if (identity.accountUuid !== undefined && identity.accountUuid.length > 0) {
		return sha256Hex(`omp-claude-device-id-v2\0${install}\0${identity.accountUuid}`)
	}
	return sha256Hex(`omp-claude-device-id-v1:${install}`)
}

/** Builds the Claude Code subscription metadata.user_id payload. */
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

/** Canonical JSON serializer matching Claude Code's subscription wire (`type`, `text`, then remaining keys). */
function canonicalStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const keys = Object.keys(record).filter((key) => record[key] !== undefined)
		const ordered = [
			...["type", "text"].filter((priority) => keys.includes(priority)),
			...keys.filter((key) => key !== "type" && key !== "text")
		]
		const entries = ordered.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`)
		return `{${entries.join(",")}}`
	}
	return JSON.stringify(value)
}

function normalizeSystemBlocks(system: string | readonly SystemBlock[] | undefined): SystemBlock[] {
	if (system === undefined) {
		return []
	}
	if (typeof system === "string") {
		return system.length > 0 ? [{ type: "text", text: system }] : []
	}
	return system.map((block) => ({ ...block }))
}

/** Prepares and encodes a MessagesRequest body for the Claude Code subscription wire with cch checksum. */
function encodeSubscriptionWireBody(
	request: Record<string, unknown>,
	messages: readonly ClaudeMessageLike[],
	identity: SubscriptionIdentity,
	sessionId: string
): string {
	const version = identity.version ?? CLAUDE_CODE_VERSION
	const existing = normalizeSystemBlocks(request.system as string | readonly SystemBlock[] | undefined)

	const hasGenerated =
		existing[0]?.text.startsWith(BILLING_PREFIX) === true &&
		(existing[1]?.text === CLAUDE_IDENTITY || existing[1]?.text === LEGACY_IDENTITY)
	if (hasGenerated) {
		existing.splice(0, 2)
	} else if (existing[0]?.text === CLAUDE_IDENTITY || existing[0]?.text === LEGACY_IDENTITY) {
		existing.splice(0, 1)
	}
	const filtered = existing.filter((block) => block.text.length > 0)

	const billingText = `${BILLING_PREFIX} cc_version=${version}.${computeFingerprint(messages, version)}; cc_entrypoint=cli; ${CCH_PLACEHOLDER};`
	const hasOneHourTtl = filtered.some((block) => block.cache_control?.ttl === "1h")
	const identityCacheControl = hasOneHourTtl
		? { type: "ephemeral" as const, ttl: "1h" }
		: { type: "ephemeral" as const }

	const systemBlocks: SystemBlock[] = [
		{ type: "text", text: billingText },
		{ type: "text", text: CLAUDE_IDENTITY, cache_control: identityCacheControl },
		...filtered
	]

	const payload: Record<string, unknown> = {
		...request,
		system: systemBlocks,
		messages,
		stream: true,
		metadata: buildSubscriptionMetadata(identity, sessionId),
		tools: request.tools ?? []
	}

	const serialized = canonicalStringify(payload)
	const markerIndex = serialized.indexOf(SYSTEM_MARKER)
	if (markerIndex === -1) {
		return serialized
	}
	const searchStart = markerIndex + SYSTEM_MARKER.length
	const searchWindow = serialized.slice(searchStart, searchStart + 180)
	const placeholderOffset = searchWindow.indexOf(CCH_PLACEHOLDER)
	if (placeholderOffset === -1) {
		return serialized
	}

	const hash = xxh64(Buffer.from(serialized, "utf8"), CCH_SEED) & CCH_MASK
	const checksum = hash.toString(16).padStart(5, "0")
	const patchStart = searchStart + placeholderOffset + 4
	return `${serialized.slice(0, patchStart)}${checksum}${serialized.slice(patchStart + 5)}`
}

/** Appends random ASCII whitespace padding before gzipping subscription wire bodies (matching Claude Code). */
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
