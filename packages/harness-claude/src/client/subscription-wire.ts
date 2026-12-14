import { xxh64 } from "#/client/xxh64.ts"
import { hash, randomBytes, randomInt } from "node:crypto"

import { isPlainRecord } from "@cantos/harness-runtime"

const CLAUDE_CODE_VERSION = "2.1.346"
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
	role: "user" | "assistant" | "system"
	content: string | readonly { readonly type: string; readonly text?: string }[]
}

/**
 * Builds the `metadata.user_id` JSON string for Claude Code requests.
 *
 * Derives a deterministic `device_id` from `sessionId` (and `accountUuid` when
 * present) so Anthropic can correlate session continuity and prompt-cache
 * affinity across multi-round turns.
 */
function buildSubscriptionMetadata(sessionId: string, accountUuid?: string): { user_id: string } {
	const deviceId =
		accountUuid !== undefined && accountUuid.length > 0
			? hash("sha256", `omp-claude-device-id-v2\0${sessionId}\0${accountUuid}`, "hex")
			: hash("sha256", `omp-claude-device-id-v1:${sessionId}`, "hex")
	const payload: Record<string, string> = {
		device_id: deviceId,
		session_id: sessionId
	}
	if (accountUuid !== undefined) {
		payload.account_uuid = accountUuid
	}
	return { user_id: JSON.stringify(payload) }
}

function hoistTypeText(_key: string, value: unknown): unknown {
	if (!isPlainRecord(value) || (!Object.hasOwn(value, "type") && !Object.hasOwn(value, "text"))) {
		return value
	}
	const ordered: Record<string, unknown> = {}
	if (Object.hasOwn(value, "type")) {
		ordered.type = value.type
	}
	if (Object.hasOwn(value, "text")) {
		ordered.text = value.text
	}
	for (const [key, entry] of Object.entries(value)) {
		if (key !== "type" && key !== "text") {
			ordered[key] = entry
		}
	}
	return ordered
}

/**
 * Serializes a JSON value with `type` and `text` keys hoisted first via native `JSON.stringify`.
 *
 * The `cch` XXH64 checksum is computed over the exact serialized wire string,
 * so key order must match Claude Code's serializer or subscription validation
 * will compute a different hash.
 */
function canonicalStringify(value: unknown): string {
	return JSON.stringify(value, hoistTypeText)
}

function extractFirstUserPromptText(messages: readonly ClaudeMessageLike[]): string {
	const firstUser = messages.find((msg) => msg.role === "user")
	if (firstUser === undefined) {
		return ""
	}
	if (typeof firstUser.content === "string") {
		return firstUser.content
	}
	const textBlocks = firstUser.content.filter(
		(block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string"
	)
	// Skip auto-attached <system-reminder> blocks (e.g. # gitStatus) to match Claude Code's prompt fingerprint.
	const userBlock = textBlocks.find((block) => !block.text.startsWith("<system-reminder>")) ?? textBlocks[0]
	return userBlock?.text ?? ""
}

/**
 * Encodes a Messages API payload for the Claude Code subscription wire.
 *
 * Prepends the `x-anthropic-billing-header` and Claude identity system blocks,
 * serializes canonically, and patches the 5-hex-char `cch=` XXH64 checksum so
 * Anthropic's subscription endpoint accepts OAuth-authenticated requests.
 */
function encodeSubscriptionWireBody(
	request: Record<string, unknown> & {
		system: readonly SystemBlock[]
		messages: readonly ClaudeMessageLike[]
	},
	opts: { sessionId: string; accountUuid?: string }
): string {
	const firstText = extractFirstUserPromptText(request.messages)
	const selected = [4, 7, 20].map((idx) => firstText[idx] ?? "0").join("")
	const fingerprint = hash("sha256", `59cf53e54c78${selected}${CLAUDE_CODE_VERSION}`, "hex").slice(0, 3)

	const start = request.system[0]?.text === CLAUDE_IDENTITY ? 1 : 0
	const filtered = request.system.slice(start).filter((block) => block.text.length > 0)
	const billingPrefix = ` cc_version=${CLAUDE_CODE_VERSION}.${fingerprint}; cc_entrypoint=cli; `
	const billingText = `${BILLING_PREFIX}${billingPrefix}${CCH_PLACEHOLDER};`
	const serialized = canonicalStringify({
		...request,
		system: [
			{ type: "text", text: billingText },
			{ type: "text", text: CLAUDE_IDENTITY, cache_control: { type: "ephemeral" as const } },
			...filtered
		],
		stream: true,
		metadata: buildSubscriptionMetadata(opts.sessionId, opts.accountUuid),
		tools: request.tools ?? []
	})
	const anchor = `${SYSTEM_MARKER}${billingPrefix}cch=`
	const anchorIdx = serialized.indexOf(anchor)
	if (anchorIdx === -1) {
		return serialized
	}
	const checksum = (xxh64(Buffer.from(serialized, "utf8"), CCH_SEED) & CCH_MASK).toString(16).padStart(5, "0")
	const patchStart = anchorIdx + anchor.length
	return `${serialized.slice(0, patchStart)}${checksum}${serialized.slice(patchStart + 5)}`
}

/**
 * Appends 1–257 bytes of random ASCII whitespace before gzip compression.
 *
 * Matches Claude Code's BREACH-style length-obfuscation padding on compressed
 * subscription payloads without altering JSON semantics.
 */
function padForGzip(body: string): Uint8Array {
	const rand = randomBytes(randomInt(GZIP_PADDING_LENGTHS))
	let pad = " "
	for (const byte of rand) {
		pad += (byte & 1) === 0 ? " " : "\t"
	}
	return Buffer.from(`${body}${pad}`, "utf8")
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
