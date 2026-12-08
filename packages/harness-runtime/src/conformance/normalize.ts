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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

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

/**
 * Decodes a plain, gzip, or zstd-compressed JSON request body into a record.
 *
 * Conformance proxies intercept raw wire bytes from upstream CLIs (e.g. Codex
 * sends zstd); decompressing here lets golden fixtures store readable JSON.
 */
function decodeJsonRequestBody(
	body: string | Uint8Array | null | undefined,
	contentEncoding?: string
): Record<string, unknown> {
	if (body === null || body === undefined) {
		return {}
	}
	const text = typeof body === "string" ? body : decodeBodyBytes(body, contentEncoding)
	if (text.trim().length === 0) {
		return {}
	}
	const parsed: unknown = JSON.parse(text.trim())
	return isPlainRecord(parsed) ? parsed : { _raw: parsed }
}

function replacePathTokens(value: string, opts: NormalizeRequestOptions): string {
	const replacements: [string, string][] = []
	if (opts.cwd !== undefined && opts.cwd.length > 0) {
		replacements.push([opts.cwd, "<cwd>"], [opts.cwd.replaceAll("/", "-"), "<cwd-slug>"])
	}
	if (opts.configDir !== undefined && opts.configDir.length > 0) {
		replacements.push([opts.configDir, "<config-dir>"])
	}
	// Replace longer paths first so a nested configDir under cwd is not shadowed by <cwd>.
	replacements.sort(([left], [right]) => right.length - left.length)
	let out = value
	for (const [token, placeholder] of replacements) {
		out = out.replaceAll(token, placeholder)
	}
	return out
}

function normalizeStringValue(value: string, opts: NormalizeRequestOptions, replaceDate: boolean): string {
	let out = replacePathTokens(value, opts).replaceAll(UUID_PATTERN, "<uuid>")
	if (replaceDate) {
		const today = opts.today ?? new Date().toISOString().slice(0, 10)
		out = out.replaceAll(today, "<date>")
	}
	return out
}

function normalizeRecord(record: Record<string, unknown>, opts: NormalizeRequestOptions): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const key of Object.keys(record).toSorted()) {
		const entry = record[key]
		if (entry !== undefined) {
			out[key] = normalizeJsonValue(entry, opts)
		}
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
	return isPlainRecord(value) ? normalizeRecord(value, opts) : value
}

function normalizeHeaderValue(key: string, rawValue: string, opts: NormalizeRequestOptions): string {
	if (key === "authorization") {
		return rawValue.startsWith("Bearer ") ? "Bearer <token>" : "<auth>"
	}
	if (key === "x-api-key") {
		return "<api-key>"
	}
	return normalizeStringValue(rawValue, opts, false)
}

function normalizeHeaders(
	rawHeaders: Readonly<Record<string, string>>,
	opts: NormalizeRequestOptions
): Record<string, string> {
	const ignored = new Set([
		...TRANSPORT_NOISE_HEADERS,
		...(opts.extraIgnoredHeaders ?? []).map((header) => header.toLowerCase())
	])
	const entries: [string, string][] = []
	for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
		const key = rawKey.toLowerCase()
		if (!ignored.has(key)) {
			entries.push([key, normalizeHeaderValue(key, rawValue, opts)])
		}
	}
	return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)))
}

/**
 * Normalizes headers and volatile fields on a captured HTTP request.
 *
 * Strips transport-noise headers, redacts credentials, and replaces ephemeral
 * values (cwd, UUIDs, dates) with stable placeholders so golden conformance
 * fixtures remain deterministic across machines and safe to commit.
 */
function normalizeCapturedRequest(req: CapturedHttpRequest, opts: NormalizeRequestOptions = {}): CapturedHttpRequest {
	return {
		round: req.round,
		method: req.method.toUpperCase(),
		path: req.path,
		headers: normalizeHeaders(req.headers, opts),
		body: normalizeRecord(req.body, opts)
	}
}

export { decodeJsonRequestBody, isPlainRecord, normalizeCapturedRequest }
export type { CapturedHttpRequest, NormalizeRequestOptions }
