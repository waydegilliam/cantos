import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import { type CapturedHttpRequest, isPlainRecord } from "./normalize.ts"

const IGNORED_FACT_HEADERS = new Set([
	"host",
	"content-length",
	"connection",
	"accept-encoding",
	"content-encoding",
	"date",
	"transfer-encoding",
	"keep-alive",
	"expect"
])
const SHORT_VALUE_LIMIT = 80
const BILLING_PREFIX = "x-anthropic-billing-header:"

/** Value-pinned entry in `upstream/differences.json` tracking an intentional divergence. */
interface DocumentedFactDifference {
	reason: string
	upstream: string
	emulated: string
}

/** Single key-level divergence between upstream facts and emulated facts. */
interface FactParityDiff {
	upstream: string
	emulated: string
}

interface ExtractFactsOptions {
	prompt: string
	prefix?: string
	skipPrefixes?: readonly string[]
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJson(item)).join(",")}]`
	}
	if (isPlainRecord(value)) {
		const entries = Object.keys(value)
			.toSorted()
			.filter((key) => value[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
		return `{${entries.join(",")}}`
	}
	return JSON.stringify(value)
}

function digestValue(value: unknown): string {
	const text = typeof value === "string" ? value : stableJson(value)
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12)
}

function shortValue(value: unknown): string {
	const text = typeof value === "string" ? value : stableJson(value)
	return text.length <= SHORT_VALUE_LIMIT ? text : `${digestValue(text)} (${text.length} chars)`
}

function toContentBlocks(content: unknown): Record<string, unknown>[] {
	if (typeof content === "string") {
		return [{ type: "text", text: content }]
	}
	if (Array.isArray(content)) {
		return content.filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
	}
	return []
}

function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => stripCacheControl(item))
	}
	if (isPlainRecord(value)) {
		const normalized: Record<string, unknown> = {}
		const hasRole = typeof value.role === "string"
		for (const key of Object.keys(value).toSorted()) {
			if (key !== "cache_control") {
				const raw = value[key]
				normalized[key] =
					hasRole && key === "content" && typeof raw === "string"
						? [{ type: "text", text: raw }]
						: stripCacheControl(raw)
			}
		}
		return normalized
	}
	return value
}

function recordMetadataFacts(out: Record<string, string>, metadata: Record<string, unknown>): void {
	for (const [name, item] of Object.entries(metadata)) {
		if (name === "user_id" && typeof item === "string" && item.startsWith("{")) {
			const parsed: unknown = JSON.parse(item)
			if (isPlainRecord(parsed)) {
				for (const [field, inner] of Object.entries(parsed)) {
					const present = typeof inner === "string" ? inner.length > 0 : Boolean(inner)
					out[`metadata.user_id.${field}`] = present ? "present" : stableJson(inner)
				}
			}
		} else {
			out[`metadata.${name}`] = name === "user_id" ? "present" : shortValue(item)
		}
	}
}

function extractBodyFacts(body: Record<string, unknown>): Record<string, string> {
	const out: Record<string, string> = {}
	for (const key of Object.keys(body).toSorted()) {
		const value = body[key]
		if (key === "messages" || key === "system" || (key === "tools" && Array.isArray(value) && value.length > 0)) {
			// Handled in dedicated sections below.
		} else if (key === "metadata" && isPlainRecord(value)) {
			recordMetadataFacts(out, value)
		} else if (key !== "cache_control" && value !== undefined) {
			out[`param:${key}`] = shortValue(value)
		}
	}

	const system = toContentBlocks(body.system)
	const firstSystemText = typeof system[0]?.text === "string" ? system[0].text : ""
	if (firstSystemText.startsWith(BILLING_PREFIX)) {
		const normalized = firstSystemText
			.replace(/cch=[0-9a-f]+/u, "cch=<hash>")
			.replace(/(?<ver>cc_version=[0-9.]+)\.[0-9a-f]+/u, "$<ver>.<hash>")
		out["system:billing-header"] = normalized
		system.shift()
	}
	out.system = String(system.length)
	for (const [idx, block] of system.entries()) {
		out[`system[${idx}]`] = shortValue(typeof block.text === "string" ? block.text : block)
	}

	const tools = Array.isArray(body.tools)
		? body.tools.filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
		: []
	out.tools = tools.map((tool, idx) => (typeof tool.name === "string" ? tool.name : `#${idx}`)).join(",")
	for (const [idx, tool] of tools.entries()) {
		const name = typeof tool.name === "string" ? tool.name : `#${idx}`
		out[`tool:${name}`] = digestValue(stripCacheControl(tool))
	}

	const marks: string[] = []
	for (const [idx, block] of system.entries()) {
		if (Object.hasOwn(block, "cache_control")) {
			marks.push(`system[${idx}]`)
		}
	}
	const messages = Array.isArray(body.messages)
		? body.messages.filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
		: []
	const lastMsgIdx = messages.length - 1
	for (const [msgIdx, message] of messages.entries()) {
		const blocks = toContentBlocks(message.content)
		for (const [partIdx, block] of blocks.entries()) {
			if (Object.hasOwn(block, "cache_control")) {
				const slot = msgIdx === lastMsgIdx ? "last" : String(msgIdx - lastMsgIdx)
				marks.push(`message[${slot}][${partIdx}]`)
			}
		}
	}
	for (const [idx, tool] of tools.entries()) {
		if (Object.hasOwn(tool, "cache_control")) {
			const name = typeof tool.name === "string" ? tool.name : `#${idx}`
			marks.push(`tool:${name}`)
		}
	}
	if (Object.hasOwn(body, "cache_control")) {
		marks.push("automatic")
	}
	out["cache markers"] = marks.length > 0 ? marks.join(" ") : "none"
	return out
}

function recordToolResultFact(out: Record<string, string>, key: string, block: Record<string, unknown>): void {
	out[key] = shortValue(block.content)
	const extra: Record<string, unknown> = {}
	for (const field of Object.keys(block).toSorted()) {
		if (field !== "type" && field !== "tool_use_id" && field !== "content") {
			extra[field] = block[field]
		}
	}
	if (Object.keys(extra).length > 0) {
		out[`${key}.fields`] = stableJson(extra)
	}
}

function recordFinalMessageFacts(
	out: Record<string, string>,
	finalMessages: readonly Record<string, unknown>[],
	prompt: string
): void {
	for (const [msgIdx, message] of finalMessages.entries()) {
		const role = typeof message.role === "string" ? message.role : "unknown"
		if (Object.hasOwn(message, "output_config")) {
			out[`m${msgIdx}.${role}.output_config`] = shortValue(message.output_config)
		}
		const blocks = toContentBlocks(message.content)
		for (const [partIdx, block] of blocks.entries()) {
			const type = typeof block.type === "string" ? block.type : "unknown"
			const key = `m${msgIdx}.${role}[${partIdx}].${type}`
			if (type === "text" && typeof block.text === "string") {
				out[key] = block.text === prompt ? "prompt" : shortValue(block.text)
			} else if (type === "tool_use" && typeof block.name === "string") {
				const { input } = block
				const inputEntries = isPlainRecord(input)
					? Object.keys(input)
							.toSorted()
							.map((field) => [field, input[field]])
					: []
				out[key] = `${block.name} ${shortValue(inputEntries)}`
			} else if (type === "tool_result") {
				recordToolResultFact(out, key, block)
			} else {
				out[key] = shortValue(block)
			}
		}
	}
}

interface RoundStabilityContext {
	requests: readonly CapturedHttpRequest[]
	base: Readonly<Record<string, string>>
	finalMessages: readonly Record<string, unknown>[]
}

function recordRoundBodyDrift(
	out: Record<string, string>,
	roundIdx: number,
	ctx: { req: CapturedHttpRequest; base: Readonly<Record<string, string>> }
): void {
	const current = extractBodyFacts(ctx.req.body)
	for (const [key, value] of Object.entries(current)) {
		if (ctx.base[key] !== value) {
			out[`r${roundIdx}.${key}`] = value
		}
	}
	for (const key of Object.keys(ctx.base)) {
		if (!Object.hasOwn(current, key)) {
			out[`r${roundIdx}.${key}`] = "<absent>"
		}
	}
}

function recordRoundStabilityFacts(out: Record<string, string>, ctx: RoundStabilityContext): void {
	for (let roundIdx = 0; roundIdx < ctx.requests.length; roundIdx += 1) {
		const req = ctx.requests[roundIdx]
		if (req !== undefined) {
			if (roundIdx > 0) {
				recordRoundBodyDrift(out, roundIdx, { req, base: ctx.base })
			}
			if (roundIdx < ctx.requests.length - 1) {
				const stripped = stripCacheControl(req.body.messages)
				const messages = Array.isArray(stripped) ? stripped : []
				const prefixSlice = ctx.finalMessages.slice(0, messages.length)
				if (!isDeepStrictEqual(messages, prefixSlice)) {
					const changed = messages.findIndex((msg, idx) => !isDeepStrictEqual(msg, prefixSlice[idx]))
					out[`r${roundIdx}.history`] = `message ${changed} changes later`
				}
			}
		}
	}
}

/**
 * Extracts NanoCode-style flat semantic parity facts from a captured multi-round turn.
 *
 * Isolates `system:billing-header` so static `system[0..n]` indices never shift,
 * checks `metadata.user_id` fields individually, sorts `anthropic-beta`, verifies
 * explicit `cache markers`, checks prefix immutability across every round, and
 * inspects every block of the final multi-round transcript.
 */
function extractRequestFacts(
	requests: readonly CapturedHttpRequest[],
	opts: ExtractFactsOptions
): Record<string, string> {
	const raw: Record<string, string> = { requests: String(requests.length) }
	const [first] = requests
	const last = requests.at(-1)
	if (first === undefined || last === undefined) {
		return raw
	}

	raw.request = `${first.method} ${first.path}`
	for (const name of Object.keys(first.headers).toSorted()) {
		if (!IGNORED_FACT_HEADERS.has(name)) {
			const rawValue = first.headers[name] ?? ""
			raw[`header:${name}`] = name === "anthropic-beta" ? rawValue.split(",").toSorted().join(",") : rawValue
		}
	}

	const base = extractBodyFacts(first.body)
	Object.assign(raw, base)

	const strippedFinal = stripCacheControl(last.body)
	const finalMessages =
		isPlainRecord(strippedFinal) && Array.isArray(strippedFinal.messages)
			? strippedFinal.messages.filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
			: []

	recordRoundStabilityFacts(raw, { requests, base, finalMessages })
	recordFinalMessageFacts(raw, finalMessages, opts.prompt)

	const skip = opts.skipPrefixes ?? []
	const prefix = opts.prefix ?? ""
	const out: Record<string, string> = {}
	for (const key of Object.keys(raw).toSorted()) {
		if (!skip.some((item) => key.startsWith(item))) {
			out[`${prefix}${key}`] = raw[key] ?? ""
		}
	}
	return out
}

/** Computes every key where upstream and emulated fact maps disagree. */
function diffParityFacts(
	upstream: Readonly<Record<string, string>>,
	emulated: Readonly<Record<string, string>>
): Record<string, FactParityDiff> {
	const keys = [...new Set([...Object.keys(upstream), ...Object.keys(emulated)])].toSorted()
	const found: Record<string, FactParityDiff> = {}
	for (const key of keys) {
		const up = upstream[key] ?? "<absent>"
		const em = emulated[key] ?? "<absent>"
		if (up !== em) {
			found[key] = { upstream: up, emulated: em }
		}
	}
	return found
}

/**
 * Enforces a NanoCode-style bidirectional value-pinned parity allowlist.
 *
 * Fails on:
 * - `+` undocumented differences (not in `differences.json`),
 * - `~` changed differences (either upstream or emulated value drifted from the pinned digest),
 * - `-` stale differences (documented in `differences.json` but no longer differing).
 */
function assertFactParity(
	found: Readonly<Record<string, FactParityDiff>>,
	documented: Readonly<Record<string, DocumentedFactDifference>>
): void {
	const lines: string[] = []
	let drift = 0
	for (const key of Object.keys(found).toSorted()) {
		const actual = found[key]
		if (actual !== undefined) {
			const expected = documented[key]
			if (expected === undefined) {
				drift += 1
				lines.push(
					`+ ${key}: upstream=${JSON.stringify(actual.upstream)} emulated=${JSON.stringify(actual.emulated)}`
				)
			} else if (expected.upstream !== actual.upstream || expected.emulated !== actual.emulated) {
				drift += 1
				lines.push(
					`~ ${key}: upstream=${JSON.stringify(actual.upstream)} emulated=${JSON.stringify(actual.emulated)}`,
					`    documented: upstream=${JSON.stringify(expected.upstream)} emulated=${JSON.stringify(expected.emulated)}`
				)
			}
		}
	}
	for (const key of Object.keys(documented).toSorted()) {
		if (!Object.hasOwn(found, key)) {
			drift += 1
			lines.push(`- ${key}: documented but no longer differs`)
		}
	}
	if (drift > 0) {
		throw new Error(
			`Upstream request parity mismatch (${Object.keys(found).length} differences, ${drift} undocumented/changed/stale):\n${lines.join("\n")}`
		)
	}
}

export { assertFactParity, diffParityFacts, extractRequestFacts }
export type { DocumentedFactDifference, FactParityDiff }
