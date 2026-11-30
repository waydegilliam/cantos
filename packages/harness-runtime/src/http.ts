import { gzipSync, zstdCompressSync } from "node:zlib"

/** Retry policy for transient HTTP failures (429, 529, 5xx, network errors). */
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

/** Structured HTTP error surfaced when a provider rejects a request. */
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

function parseRetryAfterMs(headers: Headers): number | undefined {
	const msHeader = headers.get("retry-after-ms")
	if (msHeader !== null) {
		const parsed = Number(msHeader)
		if (Number.isFinite(parsed) && parsed >= 0) {
			return Math.round(parsed)
		}
	}
	const retryAfter = headers.get("retry-after")
	if (retryAfter === null) {
		return undefined
	}
	const seconds = Number(retryAfter)
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.round(seconds * 1000)
	}
	const timestamp = Date.parse(retryAfter)
	if (Number.isFinite(timestamp)) {
		return Math.max(0, timestamp - Date.now())
	}
	return undefined
}

function isRetryableStatus(status: number): boolean {
	return (
		status === 408 ||
		status === 429 ||
		status === 500 ||
		status === 502 ||
		status === 503 ||
		status === 504 ||
		status === 529
	)
}

function toAbortError(signal?: AbortSignal): Error {
	return signal?.reason instanceof Error ? signal.reason : new Error("Aborted")
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		return Promise.resolve()
	}
	return new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(toAbortError(signal))
			return
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			reject(toAbortError(signal))
		}
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}

interface FetchWithRetryOptions {
	url: string
	method?: string
	headers?: Record<string, string>
	body?: string | Uint8Array
	signal?: AbortSignal
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

/** Sends an HTTP request with retry/backoff for transient provider status codes. */
async function fetchWithRetry(options: FetchWithRetryOptions): Promise<Response> {
	const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry }
	const doFetch = options.fetchImpl ?? fetch

	for (let attempt = 0; ; attempt += 1) {
		let requestBody: string | Uint8Array<ArrayBuffer> | undefined
		if (options.body !== undefined) {
			requestBody = typeof options.body === "string" ? options.body : new Uint8Array(options.body)
		}
		const response = await doFetch(options.url, {
			method: options.method ?? "POST",
			headers: options.headers,
			body: requestBody,
			signal: options.signal
		})

		if (response.ok) {
			return response
		}

		const retryAfterMs = parseRetryAfterMs(response.headers)
		const bodyText = await response.text().catch(() => "")
		const shouldRetryHeader = response.headers.get("x-should-retry")
		const canRetry =
			shouldRetryHeader === "false" ? false : shouldRetryHeader === "true" || isRetryableStatus(response.status)

		if (!canRetry || attempt >= policy.maxRetries || options.signal?.aborted === true) {
			throw new HarnessHttpError(response.status, bodyText, retryAfterMs)
		}

		const backoffMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * policy.multiplier ** attempt)
		await sleepWithAbort(retryAfterMs ?? backoffMs, options.signal)
	}
}

/** Compresses a UTF-8 request body with gzip at the specified level. */
function compressGzip(input: string | Uint8Array, level = 2): Uint8Array {
	const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input
	return new Uint8Array(gzipSync(bytes, { level }))
}

/** Compresses a UTF-8 request body with zstd (Node 26 built-in). */
function compressZstd(input: string | Uint8Array): Uint8Array {
	const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input
	return new Uint8Array(zstdCompressSync(bytes))
}

export { compressGzip, compressZstd, DEFAULT_RETRY_POLICY, fetchWithRetry, HarnessHttpError, parseRetryAfterMs }
export type { FetchWithRetryOptions, RetryPolicy }
