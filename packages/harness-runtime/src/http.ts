import { setTimeout as delay } from "node:timers/promises"
import { gzipSync, zstdCompressSync } from "node:zlib"

/** Retry policy for transient HTTP failures (408, 429, 5xx, network errors). */
interface RetryPolicy {
	maxRetries: number
	initialDelayMs: number
	multiplier: number
	maxDelayMs: number
}

const DEFAULT_RETRY_POLICY: RetryPolicy = {
	maxRetries: 4,
	initialDelayMs: 500,
	multiplier: 2,
	maxDelayMs: 15_000
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/**
 * Structured HTTP error surfaced when a provider rejects a request.
 *
 * Carries the raw status code, response body, and parsed `retryAfterMs` so
 * harness adapters can trigger auth refreshes on 401 or format actionable
 * provider errors without re-parsing `Error.message`.
 */
class HarnessHttpError extends Error {
	readonly status: number
	readonly body: string
	readonly retryAfterMs?: number

	constructor(status: number, body: string, retryAfterMs?: number) {
		super(`HTTP ${status}: ${body.slice(0, 500)}`)
		this.name = "HarnessHttpError"
		this.status = status
		this.body = body
		this.retryAfterMs = retryAfterMs
	}
}

/**
 * Parses the standard HTTP `Retry-After` header (delta-seconds or HTTP-date)
 * into milliseconds.
 */
function parseRetryAfterMs(headers: Headers): number | undefined {
	const retryAfter = headers.get("retry-after")?.trim()
	if (retryAfter === undefined || retryAfter.length === 0) {
		return undefined
	}
	const seconds = Number(retryAfter)
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.round(seconds * 1000)
	}
	const timestamp = Date.parse(retryAfter)
	return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined
}

interface FetchWithRetryOptions {
	url: string
	method?: string
	headers?: Record<string, string>
	body?: string | Uint8Array
	signal?: AbortSignal
	retry?: Partial<RetryPolicy>
	/** Provider-specific override for retry delay; falls back to standard `Retry-After` when `undefined`. */
	getRetryAfterMs?: (headers: Headers) => number | undefined
	/** Provider-specific override for retry eligibility; falls back to standard retryable HTTP statuses when `undefined`. */
	shouldRetry?: (response: Response) => boolean | undefined
	fetchImpl?: typeof fetch
}

function resolveRetryAfterMs(
	headers: Headers,
	getRetryAfterMs?: (headers: Headers) => number | undefined
): number | undefined {
	const custom = getRetryAfterMs?.(headers)
	return custom !== undefined && Number.isFinite(custom) && custom >= 0 ? custom : parseRetryAfterMs(headers)
}

function toFetchBody(body: string | Uint8Array | undefined): string | Uint8Array<ArrayBuffer> | undefined {
	if (!ArrayBuffer.isView(body)) {
		return body
	}
	return body.buffer instanceof ArrayBuffer
		? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
		: new Uint8Array(body)
}

/**
 * Sends an HTTP request with retry and backoff for transient failures.
 *
 * Retries standard transient statuses (408, 429, 5xx) and network errors using
 * `Retry-After` or exponential backoff. Provider-specific retry headers (such as
 * `retry-after-ms` or `x-should-retry`) can be plugged in via `getRetryAfterMs`
 * and `shouldRetry`.
 *
 * @throws {HarnessHttpError} When retries are exhausted or the status is non-retryable.
 */
async function fetchWithRetry(options: FetchWithRetryOptions): Promise<Response> {
	const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry }
	const maxRetries = Math.max(0, policy.maxRetries)
	const doFetch = options.fetchImpl ?? fetch
	const init: RequestInit = {
		method: options.method ?? "POST",
		headers: options.headers,
		body: toFetchBody(options.body),
		signal: options.signal
	}

	for (let attempt = 0; ; attempt += 1) {
		const backoffMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.multiplier ** attempt)
		const response = await doFetch(options.url, init).catch((error: unknown) => {
			if (attempt >= maxRetries || options.signal?.aborted === true) {
				throw error
			}
		})

		let delayMs = backoffMs
		if (response !== undefined) {
			if (response.ok) {
				return response
			}
			options.signal?.throwIfAborted()
			const retryAfterMs = resolveRetryAfterMs(response.headers, options.getRetryAfterMs)
			const canRetry = options.shouldRetry?.(response) ?? RETRYABLE_STATUSES.has(response.status)
			if (
				!canRetry ||
				attempt >= maxRetries ||
				(retryAfterMs !== undefined && retryAfterMs > policy.maxDelayMs)
			) {
				throw new HarnessHttpError(response.status, await response.text().catch(() => ""), retryAfterMs)
			}
			await response.body?.cancel().catch(() => undefined)
			delayMs = retryAfterMs ?? backoffMs
		}

		options.signal?.throwIfAborted()
		if (delayMs > 0) {
			await delay(delayMs, undefined, { signal: options.signal })
		}
	}
}

/**
 * Compresses a UTF-8 request body with gzip at the specified level.
 *
 * Large multi-turn payloads can exceed upstream size limits or stall on slow
 * links; level 2 balances compression ratio with low CPU overhead.
 */
function compressGzip(input: string | Uint8Array, level = 2): Uint8Array<ArrayBuffer> {
	return gzipSync(input, { level })
}

/**
 * Compresses a UTF-8 request body with zstd using Node's built-in codec.
 *
 * Matches the `Content-Encoding: zstd` wire format expected by the Codex
 * ChatGPT backend for Responses API requests.
 */
function compressZstd(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
	return zstdCompressSync(input)
}

export { compressGzip, compressZstd, DEFAULT_RETRY_POLICY, fetchWithRetry, HarnessHttpError, parseRetryAfterMs }
export type { FetchWithRetryOptions, RetryPolicy }
