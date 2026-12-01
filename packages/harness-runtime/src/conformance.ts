import { gunzipSync, zstdDecompressSync } from "node:zlib"

/** Normalized HTTP request captured during an upstream CLI or emulated harness round. */
interface CapturedHttpRequest {
	round: number
	method: string
	path: string
	headers: Record<string, string>
	body: Record<string, unknown>
}

/** Options controlling volatile field normalization when capturing or comparing requests. */
interface NormalizeRequestOptions {
	cwd?: string
	configDir?: string
	today?: string
	extraIgnoredHeaders?: readonly string[]
}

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

const TRANSPORT_NOISE_HEADERS = new Set([
	"host",
	"content-length",
	"connection",
	"date",
	"transfer-encoding",
	"keep-alive",
	"expect"
])

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu

function decodeBodyBytes(raw: Uint8Array, contentEncoding: string | undefined): string {
	const enc = contentEncoding?.toLowerCase().trim()
	if (enc === "gzip") {
		return gunzipSync(raw).toString("utf8")
	}
	if (enc === "zstd") {
		return zstdDecompressSync(raw).toString("utf8")
	}
	return Buffer.from(raw).toString("utf8")
}

/** Decodes a possibly gzip/zstd-compressed JSON request body into a plain object. */
function decodeJsonRequestBody(
	body: string | Uint8Array | null | undefined,
	contentEncoding?: string
): Record<string, unknown> {
	if (body === null || body === undefined) {
		return {}
	}
	const text = typeof body === "string" ? body : decodeBodyBytes(body, contentEncoding)
	const trimmed = text.trim()
	if (trimmed.length === 0) {
		return {}
	}
	const parsed: unknown = JSON.parse(trimmed)
	if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
		return parsed as Record<string, unknown>
	}
	return { _raw: parsed }
}

function normalizeStringValue(value: string, opts: NormalizeRequestOptions, replaceDate: boolean): string {
	let out = value
	if (opts.cwd !== undefined && opts.cwd.length > 0) {
		out = out.split(opts.cwd).join("<cwd>")
		const slugCwd = opts.cwd.replaceAll("/", "-")
		out = out.split(slugCwd).join("<cwd-slug>")
	}
	if (opts.configDir !== undefined && opts.configDir.length > 0) {
		out = out.split(opts.configDir).join("<config-dir>")
	}
	out = out.replaceAll(UUID_PATTERN, "<uuid>")
	if (replaceDate) {
		const today = opts.today ?? new Date().toISOString().slice(0, 10)
		out = out.split(today).join("<date>")
	}
	return out
}

function normalizeJsonValue(value: unknown, opts: NormalizeRequestOptions): unknown {
	if (typeof value === "string") {
		return normalizeStringValue(value, opts, true)
	}
	if (Array.isArray(value)) {
		return value.map((item) => normalizeJsonValue(item, opts))
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>
		const out: Record<string, unknown> = {}
		for (const key of Object.keys(record).toSorted()) {
			const entry = record[key]
			if (entry !== undefined) {
				out[key] = normalizeJsonValue(entry, opts)
			}
		}
		return out
	}
	return value
}

/** Normalizes headers and volatile fields (auth tokens, cwd, UUIDs, dates) on a captured HTTP request. */
function normalizeCapturedRequest(req: CapturedHttpRequest, opts: NormalizeRequestOptions = {}): CapturedHttpRequest {
	const ignored = new Set([
		...TRANSPORT_NOISE_HEADERS,
		...(opts.extraIgnoredHeaders ?? []).map((header) => header.toLowerCase())
	])
	const headers: Record<string, string> = {}

	for (const [rawKey, rawValue] of Object.entries(req.headers)) {
		const key = rawKey.toLowerCase()
		if (ignored.has(key)) {
			continue
		}
		if (key === "authorization") {
			headers[key] = rawValue.startsWith("Bearer ") ? "Bearer <token>" : "<auth>"
		} else if (key === "x-api-key") {
			headers[key] = "<api-key>"
		} else {
			headers[key] = normalizeStringValue(rawValue, opts, false)
		}
	}

	const sortedHeaders: Record<string, string> = {}
	for (const key of Object.keys(headers).toSorted()) {
		const val = headers[key]
		if (val !== undefined) {
			sortedHeaders[key] = val
		}
	}

	return {
		round: req.round,
		method: req.method.toUpperCase(),
		path: req.path,
		headers: sortedHeaders,
		body: normalizeJsonValue(req.body, opts) as Record<string, unknown>
	}
}

function deepEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) {
		return true
	}
	if (typeof left !== typeof right || left === null || right === null) {
		return false
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		if (left.length !== right.length) {
			return false
		}
		for (let idx = 0; idx < left.length; idx += 1) {
			if (!deepEqual(left[idx], right[idx])) {
				return false
			}
		}
		return true
	}
	if (typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
		const recA = left as Record<string, unknown>
		const recB = right as Record<string, unknown>
		const keysA = Object.keys(recA)
		const keysB = Object.keys(recB)
		if (keysA.length !== keysB.length) {
			return false
		}
		for (const key of keysA) {
			if (!Object.hasOwn(recB, key) || !deepEqual(recA[key], recB[key])) {
				return false
			}
		}
		return true
	}
	return false
}

function indexToolsByName(raw: unknown): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>()
	if (!Array.isArray(raw)) {
		return map
	}
	for (const entry of raw) {
		if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
			const record = entry as Record<string, unknown>
			const name = typeof record.name === "string" ? record.name : undefined
			if (name !== undefined) {
				map.set(name, record)
			}
		}
	}
	return map
}

function diffToolCatalog(
	diffs: Map<string, ConformanceDiff>,
	prefix: string,
	upstreamRaw: unknown,
	emulatedRaw: unknown
): void {
	const upTools = indexToolsByName(upstreamRaw)
	const emTools = indexToolsByName(emulatedRaw)
	const allNames = new Set([...upTools.keys(), ...emTools.keys()])
	for (const name of [...allNames].toSorted()) {
		const up = upTools.get(name)
		const em = emTools.get(name)
		if (up === undefined || em === undefined) {
			diffs.set(`${prefix}tool:${name}`, {
				key: `${prefix}tool:${name}`,
				upstream: up === undefined ? undefined : "<present>",
				emulated: em === undefined ? undefined : "<present>"
			})
		} else if (!deepEqual(up, em)) {
			diffs.set(`${prefix}tool:${name}:schema`, {
				key: `${prefix}tool:${name}:schema`,
				upstream: up,
				emulated: em
			})
		}
	}
}

function diffArrayField(
	diffs: Map<string, ConformanceDiff>,
	keyPrefix: string,
	upstreamRaw: unknown,
	emulatedRaw: unknown
): void {
	const upArr = Array.isArray(upstreamRaw) ? upstreamRaw : []
	const emArr = Array.isArray(emulatedRaw) ? emulatedRaw : []
	if (upArr.length !== emArr.length) {
		diffs.set(`${keyPrefix}:count`, {
			key: `${keyPrefix}:count`,
			upstream: upArr.length,
			emulated: emArr.length
		})
	}
	const shared = Math.min(upArr.length, emArr.length)
	for (let idx = 0; idx < shared; idx += 1) {
		if (!deepEqual(upArr[idx], emArr[idx])) {
			diffs.set(`${keyPrefix}:${idx}`, {
				key: `${keyPrefix}:${idx}`,
				upstream: upArr[idx],
				emulated: emArr[idx]
			})
		}
	}
}

/** Structurally diffs captured upstream golden requests against emulated adapter requests. */
function diffCapturedRequests(
	upstream: readonly CapturedHttpRequest[],
	emulated: readonly CapturedHttpRequest[],
	opts: DiffRequestsOptions = {}
): Map<string, ConformanceDiff> {
	const diffs = new Map<string, ConformanceDiff>()
	const ignoredHeaders = new Set((opts.ignoreHeaders ?? []).map((header) => header.toLowerCase()))

	if (upstream.length !== emulated.length) {
		diffs.set("rounds:count", {
			key: "rounds:count",
			upstream: upstream.length,
			emulated: emulated.length
		})
	}

	const count = Math.min(upstream.length, emulated.length)
	for (let roundIdx = 0; roundIdx < count; roundIdx += 1) {
		const up = upstream[roundIdx]
		const em = emulated[roundIdx]
		if (up === undefined || em === undefined) {
			continue
		}
		const prefix = roundIdx === 0 ? "" : `r${roundIdx + 1}:`

		if (up.method !== em.method) {
			diffs.set(`${prefix}url:method`, { key: `${prefix}url:method`, upstream: up.method, emulated: em.method })
		}
		if (up.path !== em.path) {
			diffs.set(`${prefix}url:path`, { key: `${prefix}url:path`, upstream: up.path, emulated: em.path })
		}

		const headerNames = new Set([...Object.keys(up.headers), ...Object.keys(em.headers)])
		for (const name of [...headerNames].toSorted()) {
			if (ignoredHeaders.has(name)) {
				continue
			}
			const upVal = up.headers[name]
			const emVal = em.headers[name]
			if (upVal !== emVal) {
				// Avoid duplicating identical round-1 header diffs on subsequent rounds.
				const r1Key = `header:${name}`
				if (roundIdx > 0 && diffs.has(r1Key)) {
					const r1 = diffs.get(r1Key)
					if (r1 !== undefined && r1.upstream === upVal && r1.emulated === emVal) {
						continue
					}
				}
				diffs.set(`${prefix}header:${name}`, {
					key: `${prefix}header:${name}`,
					upstream: upVal,
					emulated: emVal
				})
			}
		}

		const bodyKeys = new Set([...Object.keys(up.body), ...Object.keys(em.body)])
		for (const key of [...bodyKeys].toSorted()) {
			const upVal = up.body[key]
			const emVal = em.body[key]
			if (key === "tools") {
				if (roundIdx === 0) {
					diffToolCatalog(diffs, "", upVal, emVal)
				}
				continue
			}
			if (key === "system" && (Array.isArray(upVal) || Array.isArray(emVal))) {
				if (roundIdx === 0) {
					diffArrayField(diffs, "system", upVal, emVal)
				}
				continue
			}
			if (key === "messages" || key === "input") {
				diffArrayField(diffs, `${key}:r${roundIdx + 1}`, upVal, emVal)
				continue
			}
			if (!deepEqual(upVal, emVal)) {
				const r1Key = `param:${key}`
				if (roundIdx > 0 && diffs.has(r1Key)) {
					const r1 = diffs.get(r1Key)
					if (r1 !== undefined && deepEqual(r1.upstream, upVal) && deepEqual(r1.emulated, emVal)) {
						continue
					}
				}
				diffs.set(`${prefix}param:${key}`, {
					key: `${prefix}param:${key}`,
					upstream: upVal,
					emulated: emVal
				})
			}
		}
	}

	return diffs
}

function previewValue(value: unknown, maxLen = 140): string {
	if (value === undefined) {
		return "<missing>"
	}
	const raw = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value)
	if (raw.length <= maxLen) {
		return raw
	}
	return `${raw.slice(0, maxLen)}... (${raw.length} chars)`
}

/** Enforces a strict bidirectional allowlist: fails on any undocumented diff AND any stale allowlist entry. */
function assertConformance(
	diffs: ReadonlyMap<string, ConformanceDiff>,
	allowedDifferences: Readonly<Record<string, string>>
): void {
	const undocumented: ConformanceDiff[] = []
	for (const [key, diff] of diffs.entries()) {
		if (!Object.hasOwn(allowedDifferences, key)) {
			undocumented.push(diff)
		}
	}

	const stale: string[] = []
	for (const key of Object.keys(allowedDifferences)) {
		if (!diffs.has(key)) {
			stale.push(key)
		}
	}

	if (undocumented.length === 0 && stale.length === 0) {
		return
	}

	const lines: string[] = ["Upstream conformance mismatch:"]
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
	throw new Error(lines.join("\n"))
}

export { assertConformance, decodeJsonRequestBody, diffCapturedRequests, normalizeCapturedRequest }
export type { CapturedHttpRequest, ConformanceDiff, DiffRequestsOptions, NormalizeRequestOptions }
