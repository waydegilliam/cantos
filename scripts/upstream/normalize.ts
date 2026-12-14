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
	scrubHost?: boolean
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

const HOST_HEADER_PLACEHOLDERS: Readonly<Record<string, string>> = {
	"x-stainless-arch": "<arch>",
	"x-stainless-os": "<os>",
	"x-stainless-runtime-version": "<runtime-version>"
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
const HOST_ENV_LINE_PATTERN = /\n - (?<label>Platform|Shell|OS Version): [^\n]*/gu
const ENVIRONMENT_DATE_PATTERN = /(?<prefix>Today's date is (?:now )?)\d{4}-\d{2}-\d{2}/gu
const RECENT_COMMIT_PATTERN = /(?<prefix>Recent commits:\n)[0-9a-f]{7,}/gu
const DEVICE_ID_JSON_PATTERN = /(?<prefix>"device_id":")[0-9a-f]{64}(?<suffix>")/gu

/** MacOS-only heredoc warning injected by Claude Code into the Bash tool description on darwin. */
const DARWIN_BASH_HEREDOC_PARAGRAPH =
	"\n\nThis tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `\"$(cat <<'EOF' … EOF)\"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\\''`."

/** MacOS-only TCC Containers search note injected by Claude Code into the Bash tool description on darwin. */
const DARWIN_BASH_CONTAINERS_BULLET =
	"\n- `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/Group Containers` (other apps' data) unless its own arguments name one, so a plain search from above says nothing about them. This is no safeguard: `find -exec`, `-delete`, `-print0`, `grep -Z`, `--null` and others still go in."

/** Removes macOS-specific notices from Claude Code's Bash tool description so captures stay cross-platform. */
function stripDarwinBashNotices(text: string): string {
	return text.replace(DARWIN_BASH_HEREDOC_PARAGRAPH, "").replace(DARWIN_BASH_CONTAINERS_BULLET, "")
}

/** Returns true when `value` is a non-null, non-array plain object record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Decodes a plain, gzip, or zstd-compressed JSON request body into a record.
 *
 * Upstream request parity proxies intercept raw wire bytes from upstream CLIs (e.g. Codex
 * sends zstd); decompressing here lets upstream request fixtures store readable JSON.
 */
function decodeJsonRequestBody(
	body: string | Uint8Array | null | undefined,
	contentEncoding?: string
): Record<string, unknown> {
	if (body === null || body === undefined) {
		return {}
	}
	let text = ""
	if (typeof body === "string") {
		text = body
	} else {
		const enc = contentEncoding?.toLowerCase().trim()
		if (enc === "gzip") {
			text = gunzipSync(body).toString("utf8")
		} else if (enc === "zstd") {
			text = zstdDecompressSync(body).toString("utf8")
		} else {
			text = Buffer.from(body).toString("utf8")
		}
	}
	if (text.trim().length === 0) {
		return {}
	}
	const parsed: unknown = JSON.parse(text.trim())
	return isPlainRecord(parsed) ? parsed : { _raw: parsed }
}

interface NormalizeContext {
	pathReplacements: readonly [string, string][]
	dates: readonly string[]
	scrubHost: boolean
}

function formatLocalIsoDate(now: Date): string {
	const year = String(now.getFullYear()).padStart(4, "0")
	const month = String(now.getMonth() + 1).padStart(2, "0")
	const day = String(now.getDate()).padStart(2, "0")
	return `${year}-${month}-${day}`
}

function buildNormalizeContext(opts: NormalizeRequestOptions): NormalizeContext {
	const pathReplacements: [string, string][] = []
	if (opts.cwd !== undefined && opts.cwd.length > 0) {
		const slashSlug = opts.cwd.replaceAll("/", "-")
		const alphaNumSlug = opts.cwd.replaceAll(/[^a-zA-Z0-9]/gu, "-")
		pathReplacements.push([opts.cwd, "<cwd>"], [slashSlug, "<cwd-slug>"])
		if (alphaNumSlug !== slashSlug) {
			pathReplacements.push([alphaNumSlug, "<cwd-slug>"])
		}
	}
	if (opts.configDir !== undefined && opts.configDir.length > 0) {
		pathReplacements.push([opts.configDir, "<config-dir>"])
	}
	// Replace longer paths first so a nested configDir under cwd is not shadowed by <cwd>.
	pathReplacements.sort(([left], [right]) => right.length - left.length)

	let dates: string[] = []
	if (opts.today === undefined) {
		const now = new Date()
		const utcDate = now.toISOString().slice(0, 10)
		const localDate = formatLocalIsoDate(now)
		dates = localDate === utcDate ? [utcDate] : [utcDate, localDate]
	} else if (opts.today.length > 0) {
		dates = [opts.today]
	}

	return { pathReplacements, dates, scrubHost: opts.scrubHost === true }
}

function normalizeStringValue(value: string, ctx: NormalizeContext, replaceDate: boolean): string {
	let out = value
	for (const [token, placeholder] of ctx.pathReplacements) {
		out = out.replaceAll(token, placeholder)
	}
	if (ctx.scrubHost) {
		out = out.replaceAll(HOST_ENV_LINE_PATTERN, "\n - $<label>: <host>")
		out = out.replaceAll(ENVIRONMENT_DATE_PATTERN, "$<prefix><date>")
		out = out.replaceAll(RECENT_COMMIT_PATTERN, "$<prefix><commit>")
		out = out.replaceAll(DEVICE_ID_JSON_PATTERN, "$<prefix><device-id>$<suffix>")
		out = stripDarwinBashNotices(out)
	}
	out = out.replaceAll(UUID_PATTERN, "<uuid>")
	if (replaceDate) {
		for (const date of ctx.dates) {
			out = out.replaceAll(date, "<date>")
		}
	}
	return out
}

function normalizeRecord(record: Record<string, unknown>, ctx: NormalizeContext): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const key of Object.keys(record).toSorted()) {
		const entry = record[key]
		if (entry !== undefined) {
			out[key] = normalizeJsonValue(entry, ctx)
		}
	}
	return out
}

function normalizeJsonValue(value: unknown, ctx: NormalizeContext): unknown {
	if (typeof value === "string") {
		return normalizeStringValue(value, ctx, true)
	}
	if (Array.isArray(value)) {
		return value.map((item) => normalizeJsonValue(item, ctx))
	}
	return isPlainRecord(value) ? normalizeRecord(value, ctx) : value
}

function normalizeHeaders(rawHeaders: Readonly<Record<string, string>>, ctx: NormalizeContext): Record<string, string> {
	const entries: [string, string][] = []
	for (const [rawKey, rawValue] of Object.entries(rawHeaders)) {
		const key = rawKey.toLowerCase()
		if (!TRANSPORT_NOISE_HEADERS.has(key)) {
			let value = ""
			const hostPlaceholder = ctx.scrubHost ? HOST_HEADER_PLACEHOLDERS[key] : undefined
			if (key === "authorization") {
				value = rawValue.startsWith("Bearer ") ? "Bearer <token>" : "<auth>"
			} else if (key === "x-api-key") {
				value = "<api-key>"
			} else if (hostPlaceholder === undefined) {
				value = normalizeStringValue(rawValue, ctx, false)
			} else {
				value = hostPlaceholder
			}
			entries.push([key, value])
		}
	}
	return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)))
}

/**
 * Normalizes headers and volatile fields on a captured HTTP request.
 *
 * Strips transport-noise headers, redacts credentials, and replaces ephemeral
 * values (cwd, UUIDs, dates, and optionally host OS/shell/commit info) with
 * stable placeholders so upstream request fixtures stay deterministic across
 * macOS and Linux CI and remain safe to commit.
 */
function normalizeCapturedRequest(req: CapturedHttpRequest, opts: NormalizeRequestOptions = {}): CapturedHttpRequest {
	const ctx = buildNormalizeContext(opts)
	return {
		round: req.round,
		method: req.method.toUpperCase(),
		path: req.path,
		headers: normalizeHeaders(req.headers, ctx),
		body: normalizeRecord(req.body, ctx)
	}
}

export {
	DARWIN_BASH_CONTAINERS_BULLET,
	DARWIN_BASH_HEREDOC_PARAGRAPH,
	decodeJsonRequestBody,
	isPlainRecord,
	normalizeCapturedRequest,
	stripDarwinBashNotices
}
export type { CapturedHttpRequest, NormalizeRequestOptions }
