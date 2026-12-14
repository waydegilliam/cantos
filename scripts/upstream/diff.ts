import { isDeepStrictEqual } from "node:util"

import { type CapturedHttpRequest, isPlainRecord } from "./normalize.ts"

/** A single structural divergence between an upstream request and an emulated request. */
interface RequestParityDiff {
	key: string
	upstream: unknown
	emulated: unknown
}

interface RoundDiffContext {
	roundIdx: number
	prefix: string
}

interface RoundDiffMeta extends RoundDiffContext {
	r1Key: string
}

interface ArrayDiffMeta extends RoundDiffContext {
	keyPrefix: string
}

interface BodyKeyDiffContext extends RoundDiffContext {
	key: string
}

function sortedUnion(left: Iterable<string>, right: Iterable<string>): string[] {
	return [...new Set([...left, ...right])].toSorted()
}

function indexToolsByName(raw: unknown): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>()
	if (!Array.isArray(raw)) {
		return map
	}
	for (const [idx, entry] of raw.entries()) {
		if (isPlainRecord(entry)) {
			let name = `#${idx}`
			if (typeof entry.name === "string") {
				;({ name } = entry)
			} else if (typeof entry.type === "string") {
				name = entry.type
			}
			map.set(name, entry)
		}
	}
	return map
}

function recordRoundDiff(
	diffs: Map<string, RequestParityDiff>,
	meta: RoundDiffMeta,
	pair: { upstream: unknown; emulated: unknown }
): void {
	if (meta.roundIdx > 0) {
		const prev = diffs.get(meta.r1Key)
		if (
			prev !== undefined &&
			isDeepStrictEqual(prev.upstream, pair.upstream) &&
			isDeepStrictEqual(prev.emulated, pair.emulated)
		) {
			return
		}
	}
	const key = `${meta.prefix}${meta.r1Key}`
	diffs.set(key, { key, upstream: pair.upstream, emulated: pair.emulated })
}

function diffToolCatalog(
	diffs: Map<string, RequestParityDiff>,
	ctx: { roundIdx: number; prefix: string },
	pair: { upstream: unknown; emulated: unknown }
): void {
	const upTools = indexToolsByName(pair.upstream)
	const emTools = indexToolsByName(pair.emulated)
	for (const name of sortedUnion(upTools.keys(), emTools.keys())) {
		const up = upTools.get(name)
		const em = emTools.get(name)
		if (up === undefined || em === undefined) {
			recordRoundDiff(
				diffs,
				{ roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `tool:${name}` },
				{
					upstream: up === undefined ? undefined : "<present>",
					emulated: em === undefined ? undefined : "<present>"
				}
			)
		} else if (!isDeepStrictEqual(up, em)) {
			recordRoundDiff(
				diffs,
				{ roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `tool:${name}:schema` },
				{ upstream: up, emulated: em }
			)
		}
	}
}

function diffArrayField(
	diffs: Map<string, RequestParityDiff>,
	meta: ArrayDiffMeta,
	pair: { upstream: readonly unknown[]; emulated: readonly unknown[] }
): void {
	if (pair.upstream.length !== pair.emulated.length) {
		recordRoundDiff(
			diffs,
			{ roundIdx: meta.roundIdx, prefix: meta.prefix, r1Key: `${meta.keyPrefix}:count` },
			{ upstream: pair.upstream.length, emulated: pair.emulated.length }
		)
	}
	const shared = Math.min(pair.upstream.length, pair.emulated.length)
	for (let idx = 0; idx < shared; idx += 1) {
		if (!isDeepStrictEqual(pair.upstream[idx], pair.emulated[idx])) {
			recordRoundDiff(
				diffs,
				{ roundIdx: meta.roundIdx, prefix: meta.prefix, r1Key: `${meta.keyPrefix}:${idx}` },
				{ upstream: pair.upstream[idx], emulated: pair.emulated[idx] }
			)
		}
	}
}

function diffRoundHeaders(
	diffs: Map<string, RequestParityDiff>,
	ctx: { roundIdx: number; prefix: string },
	pair: { upstream: Record<string, string>; emulated: Record<string, string> }
): void {
	for (const name of sortedUnion(Object.keys(pair.upstream), Object.keys(pair.emulated))) {
		const upVal = pair.upstream[name]
		const emVal = pair.emulated[name]
		if (upVal !== emVal) {
			recordRoundDiff(
				diffs,
				{ roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `header:${name}` },
				{ upstream: upVal, emulated: emVal }
			)
		}
	}
}

function diffRoundBodyKey(
	diffs: Map<string, RequestParityDiff>,
	ctx: BodyKeyDiffContext,
	pair: { upstream: unknown; emulated: unknown }
): void {
	if (ctx.key === "tools") {
		diffToolCatalog(diffs, ctx, pair)
	} else if (
		(ctx.key === "system" || ctx.key === "messages" || ctx.key === "input") &&
		Array.isArray(pair.upstream) &&
		Array.isArray(pair.emulated)
	) {
		const meta =
			ctx.key === "system"
				? { roundIdx: ctx.roundIdx, prefix: ctx.prefix, keyPrefix: "system" }
				: { roundIdx: 0, prefix: "", keyPrefix: `${ctx.key}:r${ctx.roundIdx + 1}` }
		diffArrayField(diffs, meta, { upstream: pair.upstream, emulated: pair.emulated })
	} else if (!isDeepStrictEqual(pair.upstream, pair.emulated)) {
		recordRoundDiff(diffs, { roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `param:${ctx.key}` }, pair)
	}
}

function diffSingleRound(
	diffs: Map<string, RequestParityDiff>,
	roundIdx: number,
	pair: { upstream: CapturedHttpRequest; emulated: CapturedHttpRequest }
): void {
	const prefix = roundIdx === 0 ? "" : `r${roundIdx + 1}:`
	if (pair.upstream.method !== pair.emulated.method) {
		recordRoundDiff(
			diffs,
			{ roundIdx, prefix, r1Key: "url:method" },
			{ upstream: pair.upstream.method, emulated: pair.emulated.method }
		)
	}
	if (pair.upstream.path !== pair.emulated.path) {
		recordRoundDiff(
			diffs,
			{ roundIdx, prefix, r1Key: "url:path" },
			{ upstream: pair.upstream.path, emulated: pair.emulated.path }
		)
	}
	diffRoundHeaders(diffs, { roundIdx, prefix }, { upstream: pair.upstream.headers, emulated: pair.emulated.headers })
	for (const key of sortedUnion(Object.keys(pair.upstream.body), Object.keys(pair.emulated.body))) {
		diffRoundBodyKey(
			diffs,
			{ roundIdx, prefix, key },
			{ upstream: pair.upstream.body[key], emulated: pair.emulated.body[key] }
		)
	}
}

/**
 * Structurally diffs captured upstream requests against emulated requests.
 *
 * Indexes tools by name and deduplicates repeated round-1 diffs across follow-up
 * rounds so request parity reports pinpoint real protocol drift instead of noisy
 * array-ordering or multi-round duplicates.
 */
function diffCapturedRequests(
	upstream: readonly CapturedHttpRequest[],
	emulated: readonly CapturedHttpRequest[]
): Map<string, RequestParityDiff> {
	const diffs = new Map<string, RequestParityDiff>()
	if (upstream.length !== emulated.length) {
		diffs.set("rounds:count", { key: "rounds:count", upstream: upstream.length, emulated: emulated.length })
	}
	for (let roundIdx = 0; roundIdx < Math.min(upstream.length, emulated.length); roundIdx += 1) {
		const up = upstream[roundIdx]
		const em = emulated[roundIdx]
		if (up !== undefined && em !== undefined) {
			diffSingleRound(diffs, roundIdx, { upstream: up, emulated: em })
		}
	}
	return diffs
}

function previewValue(value: unknown, maxLen = 140): string {
	if (value === undefined) {
		return "<missing>"
	}
	const raw = JSON.stringify(value)
	return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen)}... (${raw.length} chars)`
}

function formatMismatchReport(undocumented: readonly RequestParityDiff[], stale: readonly string[]): string {
	const lines = ["Upstream request parity mismatch:"]
	if (undocumented.length > 0) {
		lines.push("", `Undocumented differences (${undocumented.length}):`)
		for (const diff of undocumented) {
			lines.push(
				`  - ${diff.key}: upstream=${previewValue(diff.upstream)} | emulated=${previewValue(diff.emulated)}`
			)
		}
	}
	if (stale.length > 0) {
		lines.push("", `Stale allowlist entries (${stale.length}) — remove from differences.json:`)
		for (const key of stale) {
			lines.push(`  - ${key}`)
		}
	}
	return lines.join("\n")
}

/**
 * Enforces a strict bidirectional request parity allowlist against request diffs.
 *
 * Fails on undocumented divergences to catch accidental wire-protocol drift, and
 * fails on stale allowlist entries so resolved gaps are removed immediately.
 *
 * @throws {Error} With a formatted report listing undocumented diffs and stale keys.
 */
function assertRequestParity(
	diffs: ReadonlyMap<string, RequestParityDiff>,
	allowedDifferences: Readonly<Record<string, string>>
): void {
	const undocumented = [...diffs.values()].filter((diff) => !Object.hasOwn(allowedDifferences, diff.key))
	const stale = Object.keys(allowedDifferences).filter((key) => !diffs.has(key))
	if (undocumented.length > 0 || stale.length > 0) {
		throw new Error(formatMismatchReport(undocumented, stale))
	}
}

export { assertRequestParity, diffCapturedRequests }
export type { RequestParityDiff }
