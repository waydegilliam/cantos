import { type CapturedHttpRequest, isPlainRecord } from "./conformance-normalize.ts"

/** A single structural divergence between an upstream golden request and an emulated request. */
interface ConformanceDiff {
	key: string
	upstream: unknown
	emulated: unknown
}

/** Options controlling request diffing granularity. */
interface DiffRequestsOptions {
	ignoreHeaders?: readonly string[]
}

function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
	const keys = Object.keys(left)
	if (keys.length !== Object.keys(right).length) {
		return false
	}
	return keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
}

function deepEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) {
		return true
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, idx) => deepEqual(item, right[idx]))
	}
	if (isPlainRecord(left) && isPlainRecord(right)) {
		return recordsEqual(left, right)
	}
	return false
}

function resolveToolKey(entry: Record<string, unknown>, idx: number): string {
	if (typeof entry.name === "string") {
		return entry.name
	}
	return typeof entry.type === "string" ? entry.type : `#${idx}`
}

function indexToolsByName(raw: unknown): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>()
	if (!Array.isArray(raw)) {
		return map
	}
	for (const [idx, entry] of raw.entries()) {
		if (isPlainRecord(entry)) {
			map.set(resolveToolKey(entry, idx), entry)
		}
	}
	return map
}

function recordRoundDiff(
	diffs: Map<string, ConformanceDiff>,
	meta: { roundIdx: number; prefix: string; r1Key: string },
	pair: { upstream: unknown; emulated: unknown }
): void {
	if (!isSameAsRoundOne(diffs, meta, pair)) {
		const key = `${meta.prefix}${meta.r1Key}`
		diffs.set(key, { key, upstream: pair.upstream, emulated: pair.emulated })
	}
}

function diffToolCatalog(
	diffs: Map<string, ConformanceDiff>,
	ctx: { roundIdx: number; prefix: string },
	pair: { upstream: unknown; emulated: unknown }
): void {
	const upTools = indexToolsByName(pair.upstream)
	const emTools = indexToolsByName(pair.emulated)
	for (const name of [...new Set([...upTools.keys(), ...emTools.keys()])].toSorted()) {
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
		} else if (!deepEqual(up, em)) {
			recordRoundDiff(
				diffs,
				{ roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `tool:${name}:schema` },
				{ upstream: up, emulated: em }
			)
		}
	}
}

function diffArrayField(
	diffs: Map<string, ConformanceDiff>,
	meta: { roundIdx: number; prefix: string; keyPrefix: string },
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
		if (!deepEqual(pair.upstream[idx], pair.emulated[idx])) {
			recordRoundDiff(
				diffs,
				{ roundIdx: meta.roundIdx, prefix: meta.prefix, r1Key: `${meta.keyPrefix}:${idx}` },
				{ upstream: pair.upstream[idx], emulated: pair.emulated[idx] }
			)
		}
	}
}

function isSameAsRoundOne(
	diffs: ReadonlyMap<string, ConformanceDiff>,
	meta: { roundIdx: number; r1Key: string },
	pair: { upstream: unknown; emulated: unknown }
): boolean {
	if (meta.roundIdx === 0) {
		return false
	}
	const prev = diffs.get(meta.r1Key)
	return prev !== undefined && deepEqual(prev.upstream, pair.upstream) && deepEqual(prev.emulated, pair.emulated)
}

function diffRoundHeaders(
	diffs: Map<string, ConformanceDiff>,
	ctx: { roundIdx: number; prefix: string; ignored: ReadonlySet<string> },
	pair: { upstream: Record<string, string>; emulated: Record<string, string> }
): void {
	const names = [...new Set([...Object.keys(pair.upstream), ...Object.keys(pair.emulated)])].toSorted()
	for (const name of names) {
		const upVal = pair.upstream[name]
		const emVal = pair.emulated[name]
		const shouldRecord =
			!ctx.ignored.has(name) &&
			upVal !== emVal &&
			!isSameAsRoundOne(
				diffs,
				{ roundIdx: ctx.roundIdx, r1Key: `header:${name}` },
				{ upstream: upVal, emulated: emVal }
			)
		if (shouldRecord) {
			diffs.set(`${ctx.prefix}header:${name}`, {
				key: `${ctx.prefix}header:${name}`,
				upstream: upVal,
				emulated: emVal
			})
		}
	}
}

function diffRoundBodyKey(
	diffs: Map<string, ConformanceDiff>,
	ctx: { roundIdx: number; prefix: string; key: string },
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
	} else if (!deepEqual(pair.upstream, pair.emulated)) {
		recordRoundDiff(diffs, { roundIdx: ctx.roundIdx, prefix: ctx.prefix, r1Key: `param:${ctx.key}` }, pair)
	}
}

function diffSingleRound(
	diffs: Map<string, ConformanceDiff>,
	ctx: { roundIdx: number; ignored: ReadonlySet<string> },
	pair: { upstream: CapturedHttpRequest; emulated: CapturedHttpRequest }
): void {
	const prefix = ctx.roundIdx === 0 ? "" : `r${ctx.roundIdx + 1}:`
	if (pair.upstream.method !== pair.emulated.method) {
		recordRoundDiff(
			diffs,
			{ roundIdx: ctx.roundIdx, prefix, r1Key: "url:method" },
			{ upstream: pair.upstream.method, emulated: pair.emulated.method }
		)
	}
	if (pair.upstream.path !== pair.emulated.path) {
		recordRoundDiff(
			diffs,
			{ roundIdx: ctx.roundIdx, prefix, r1Key: "url:path" },
			{ upstream: pair.upstream.path, emulated: pair.emulated.path }
		)
	}
	diffRoundHeaders(
		diffs,
		{ roundIdx: ctx.roundIdx, prefix, ignored: ctx.ignored },
		{
			upstream: pair.upstream.headers,
			emulated: pair.emulated.headers
		}
	)
	const bodyKeys = [...new Set([...Object.keys(pair.upstream.body), ...Object.keys(pair.emulated.body)])].toSorted()
	for (const key of bodyKeys) {
		diffRoundBodyKey(
			diffs,
			{ roundIdx: ctx.roundIdx, prefix, key },
			{
				upstream: pair.upstream.body[key],
				emulated: pair.emulated.body[key]
			}
		)
	}
}

/**
 * Structurally diffs captured upstream golden requests against emulated requests.
 *
 * Indexes tools by name and deduplicates repeated round-1 diffs across follow-up
 * rounds so conformance reports pinpoint real protocol drift instead of noisy
 * array-ordering or multi-round duplicates.
 */
function diffCapturedRequests(
	upstream: readonly CapturedHttpRequest[],
	emulated: readonly CapturedHttpRequest[],
	opts: DiffRequestsOptions = {}
): Map<string, ConformanceDiff> {
	const diffs = new Map<string, ConformanceDiff>()
	const ignored = new Set((opts.ignoreHeaders ?? []).map((header) => header.toLowerCase()))
	if (upstream.length !== emulated.length) {
		diffs.set("rounds:count", { key: "rounds:count", upstream: upstream.length, emulated: emulated.length })
	}
	for (let roundIdx = 0; roundIdx < Math.min(upstream.length, emulated.length); roundIdx += 1) {
		const up = upstream[roundIdx]
		const em = emulated[roundIdx]
		if (up !== undefined && em !== undefined) {
			diffSingleRound(diffs, { roundIdx, ignored }, { upstream: up, emulated: em })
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

function formatMismatchReport(undocumented: readonly ConformanceDiff[], stale: readonly string[]): string {
	const lines = ["Upstream conformance mismatch:"]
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
 * Enforces a strict bidirectional conformance allowlist against request diffs.
 *
 * Fails on undocumented divergences to catch accidental wire-protocol drift, and
 * fails on stale allowlist entries so resolved gaps are removed immediately.
 *
 * @throws {Error} With a formatted report listing undocumented diffs and stale keys.
 */
function assertConformance(
	diffs: ReadonlyMap<string, ConformanceDiff>,
	allowedDifferences: Readonly<Record<string, string>>
): void {
	const undocumented = [...diffs.values()].filter((diff) => !Object.hasOwn(allowedDifferences, diff.key))
	const stale = Object.keys(allowedDifferences).filter((key) => !diffs.has(key))
	if (undocumented.length > 0 || stale.length > 0) {
		throw new Error(formatMismatchReport(undocumented, stale))
	}
}

export { decodeJsonRequestBody, normalizeCapturedRequest } from "./conformance-normalize.ts"
export type { CapturedHttpRequest, NormalizeRequestOptions } from "./conformance-normalize.ts"
export { assertConformance, diffCapturedRequests }
export type { ConformanceDiff, DiffRequestsOptions }
