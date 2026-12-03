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

function indexToolsByName(raw: unknown): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>()
	if (!Array.isArray(raw)) {
		return map
	}
	for (const entry of raw) {
		if (isPlainRecord(entry) && typeof entry.name === "string") {
			map.set(entry.name, entry)
		}
	}
	return map
}

function diffToolCatalog(diffs: Map<string, ConformanceDiff>, upstreamRaw: unknown, emulatedRaw: unknown): void {
	const upTools = indexToolsByName(upstreamRaw)
	const emTools = indexToolsByName(emulatedRaw)
	for (const name of [...new Set([...upTools.keys(), ...emTools.keys()])].toSorted()) {
		const up = upTools.get(name)
		const em = emTools.get(name)
		if (up === undefined || em === undefined) {
			diffs.set(`tool:${name}`, {
				key: `tool:${name}`,
				upstream: up === undefined ? undefined : "<present>",
				emulated: em === undefined ? undefined : "<present>"
			})
		} else if (!deepEqual(up, em)) {
			diffs.set(`tool:${name}:schema`, { key: `tool:${name}:schema`, upstream: up, emulated: em })
		}
	}
}

function diffArrayField(
	diffs: Map<string, ConformanceDiff>,
	keyPrefix: string,
	pair: { upstream: unknown; emulated: unknown }
): void {
	const upArr = Array.isArray(pair.upstream) ? pair.upstream : []
	const emArr = Array.isArray(pair.emulated) ? pair.emulated : []
	if (upArr.length !== emArr.length) {
		diffs.set(`${keyPrefix}:count`, { key: `${keyPrefix}:count`, upstream: upArr.length, emulated: emArr.length })
	}
	const shared = Math.min(upArr.length, emArr.length)
	for (let idx = 0; idx < shared; idx += 1) {
		if (!deepEqual(upArr[idx], emArr[idx])) {
			diffs.set(`${keyPrefix}:${idx}`, { key: `${keyPrefix}:${idx}`, upstream: upArr[idx], emulated: emArr[idx] })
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
		if (ctx.roundIdx === 0) {
			diffToolCatalog(diffs, pair.upstream, pair.emulated)
		}
	} else if (ctx.key === "system" && (Array.isArray(pair.upstream) || Array.isArray(pair.emulated))) {
		if (ctx.roundIdx === 0) {
			diffArrayField(diffs, "system", pair)
		}
	} else if (ctx.key === "messages" || ctx.key === "input") {
		diffArrayField(diffs, `${ctx.key}:r${ctx.roundIdx + 1}`, pair)
	} else if (
		!deepEqual(pair.upstream, pair.emulated) &&
		!isSameAsRoundOne(diffs, { roundIdx: ctx.roundIdx, r1Key: `param:${ctx.key}` }, pair)
	) {
		diffs.set(`${ctx.prefix}param:${ctx.key}`, {
			key: `${ctx.prefix}param:${ctx.key}`,
			upstream: pair.upstream,
			emulated: pair.emulated
		})
	}
}

function diffSingleRound(
	diffs: Map<string, ConformanceDiff>,
	ctx: { roundIdx: number; ignored: ReadonlySet<string> },
	pair: { upstream: CapturedHttpRequest; emulated: CapturedHttpRequest }
): void {
	const prefix = ctx.roundIdx === 0 ? "" : `r${ctx.roundIdx + 1}:`
	if (pair.upstream.method !== pair.emulated.method) {
		diffs.set(`${prefix}url:method`, {
			key: `${prefix}url:method`,
			upstream: pair.upstream.method,
			emulated: pair.emulated.method
		})
	}
	if (pair.upstream.path !== pair.emulated.path) {
		diffs.set(`${prefix}url:path`, {
			key: `${prefix}url:path`,
			upstream: pair.upstream.path,
			emulated: pair.emulated.path
		})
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
