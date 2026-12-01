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

function parseNonNegativeNumber(raw: string | null): number | undefined {
	if (raw === null) {
		return undefined
	}
	const parsed = Number(raw)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parseRetryAfterHeader(retryAfter: string | null): number | undefined {
	if (retryAfter === null) {
		return undefined
	}
	const seconds = parseNonNegativeNumber(retryAfter)
	if (seconds !== undefined) {
		return Math.round(seconds * 1000)
	}
	const timestamp = Date.parse(retryAfter)
	return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined
}

function parseRetryAfterMs(headers: Headers): number | undefined {
	const msValue = parseNonNegativeNumber(headers.get("retry-after-ms"))
	return msValue === undefined ? parseRetryAfterHeader(headers.get("retry-after")) : Math.round(msValue)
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

function buildRequestBody(body: string | Uint8Array | undefined): string | Uint8Array<ArrayBuffer> | undefined {
	if (body === undefined) {
		return undefined
	}
	return typeof body === "string" ? body : new Uint8Array(body)
}

function canRetryResponse(response: Response): boolean {
	const shouldRetryHeader = response.headers.get("x-should-retry")
	if (shouldRetryHeader === "false") {
		return false
	}
	return shouldRetryHeader === "true" || isRetryableStatus(response.status)
}

async function handleFailedResponse(
	response: Response,
	ctx: { attempt: number; policy: RetryPolicy; signal?: AbortSignal }
): Promise<void> {
	const retryAfterMs = parseRetryAfterMs(response.headers)
	const bodyText = await response.text().catch(() => "")
	if (!canRetryResponse(response) || ctx.attempt >= ctx.policy.maxRetries || ctx.signal?.aborted === true) {
		throw new HarnessHttpError(response.status, bodyText, retryAfterMs)
	}
	const backoffMs = Math.min(ctx.policy.maxDelayMs, ctx.policy.initialDelayMs * ctx.policy.multiplier ** ctx.attempt)
	await sleepWithAbort(retryAfterMs ?? backoffMs, ctx.signal)
}

/** Sends an HTTP request with retry/backoff for transient provider status codes. */
async function fetchWithRetry(options: FetchWithRetryOptions): Promise<Response> {
	const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry }
	const doFetch = options.fetchImpl ?? fetch

	for (let attempt = 0; ; attempt += 1) {
		const response = await doFetch(options.url, {
			method: options.method ?? "POST",
			headers: options.headers,
			body: buildRequestBody(options.body),
			signal: options.signal
		})
		if (response.ok) {
			return response
		}
		await handleFailedResponse(response, { attempt, policy, signal: options.signal })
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
