const DEFAULT_TOKEN_TIMEOUT_MS = 20_000
const MAX_ERROR_BODY_LENGTH = 500
const URL_PATTERN = /https?:\/\/[^\s"'<>()[\],;]+/giu
const JSON_SECRET_FIELD = /"(?<key>access_token|refresh_token|id_token|client_secret)"\s*:\s*"(?:[^"\\]|\\.)*"/giu
const SENSITIVE_PARAM_KEYS = new Set([
	"assertion",
	"client_secret",
	"code",
	"code_verifier",
	"refresh_token",
	"subject_token"
])
const SENSITIVE_URL_QUERY_KEYS = new Set([
	"access_token",
	"api_key",
	"client_secret",
	"code",
	"code_verifier",
	"id_token",
	"key",
	"refresh_token",
	"requested_token",
	"state",
	"subject_token",
	"token"
])

/** Options for executing a hardened OAuth token exchange or refresh `POST` request. */
interface OauthTokenRequestOptions {
	/** OAuth token endpoint URL. */
	url: string
	/** Wire format for `params`: `"json"` (`application/json`) or `"form"` (`application/x-www-form-urlencoded`). */
	encoding: "json" | "form"
	/** Token request parameters; values under sensitive keys are scrubbed from any thrown error. */
	params: Readonly<Record<string, string>>
	/** Caller-supplied prefix prepended to thrown error messages (e.g. `"Token exchange failed"`). */
	errorPrefix: string
	/** Optional `fetch` implementation override for testing or custom transports. */
	fetchImpl?: typeof fetch
	/** Per-request timeout in milliseconds (default: 20,000 ms). */
	timeoutMs?: number
	/** Optional caller abort signal composed with the internal request timeout. */
	signal?: AbortSignal
}

/**
 * Redacts credentials, fragments, and sensitive query parameters from a URL found in error text.
 *
 * Strips embedded userinfo (`username`/`password`), clears the `#fragment`, replaces values for
 * keys in `SENSITIVE_URL_QUERY_KEYS` with `"<redacted>"`, and returns `"<invalid-url>"` when
 * parsing fails so malformed URLs cannot leak raw secrets into logs or error messages.
 */
function redactUrl(rawUrl: string): string {
	const parsed = URL.parse(rawUrl)
	if (parsed === null) {
		return "<invalid-url>"
	}
	parsed.username = ""
	parsed.password = ""
	parsed.hash = ""
	const entries = [...parsed.searchParams.entries()]
	if (entries.length > 0) {
		const redacted = new URLSearchParams()
		for (const [key, value] of entries) {
			redacted.append(key, SENSITIVE_URL_QUERY_KEYS.has(key.toLowerCase()) ? "<redacted>" : value)
		}
		parsed.search = redacted.toString()
	}
	return parsed.toString()
}

/**
 * Sanitizes upstream response bodies and transport error text before surfacing them in thrown errors.
 *
 * Redacts embedded URLs, replaces known request secrets longest-first across raw, form-encoded,
 * percent-encoded, and JSON-escaped forms (preventing partial matches from leaking fragments),
 * masks common JSON token fields, replaces control characters with spaces, and caps length at
 * `MAX_ERROR_BODY_LENGTH`.
 */
function redactOauthErrorText(text: string, secrets: readonly string[]): string {
	let out = text.replaceAll(URL_PATTERN, (matched) => redactUrl(matched))
	const sortedSecrets = [...new Set(secrets.filter((secret) => secret.length > 0))].toSorted(
		(left, right) => right.length - left.length
	)
	for (const secret of sortedSecrets) {
		const formEncoded = new URLSearchParams([["k", secret]]).toString().slice(2)
		const jsonEncoded = JSON.stringify(secret).slice(1, -1)
		out = out
			.replaceAll(formEncoded, "[REDACTED]")
			.replaceAll(encodeURIComponent(secret), "[REDACTED]")
			.replaceAll(jsonEncoded, "[REDACTED]")
			.replaceAll(secret, "[REDACTED]")
	}
	out = out.replaceAll(JSON_SECRET_FIELD, '"$<key>":"[REDACTED]"')
	return out
		.replaceAll(/\p{Cc}/gu, " ")
		.trim()
		.slice(0, MAX_ERROR_BODY_LENGTH)
}

/**
 * Formats a transport error message, appending `error.cause.message` when distinct.
 *
 * Node's `fetch` wraps network, TLS, and redirect failures in a generic `TypeError("fetch failed")`
 * with the underlying reason on `cause`; surfacing both preserves actionable diagnostics prior to
 * secret redaction.
 */
function formatTransportError(error: unknown): string {
	if (error instanceof Error) {
		const causeMsg = error.cause instanceof Error ? error.cause.message : undefined
		return causeMsg !== undefined && causeMsg.length > 0 && !error.message.includes(causeMsg)
			? `${error.message} (${causeMsg})`
			: error.message
	}
	return String(error)
}

/**
 * Executes a single-shot OAuth token exchange or refresh `POST` request and returns the parsed JSON body.
 *
 * Disables HTTP redirects (`redirect: "error"`) so `code`, `code_verifier`, and
 * `refresh_token` cannot leak to a redirect target, never retries (authorization
 * codes are single-use), enforces a request timeout, and scrubs request secrets
 * and URL credentials/query tokens from thrown errors.
 *
 * @throws {Error} When transport fails, a redirect occurs, the status is non-2xx, or the body is not valid JSON.
 */
async function postOauthToken(options: OauthTokenRequestOptions): Promise<unknown> {
	const doFetch = options.fetchImpl ?? fetch
	const secrets: string[] = []
	for (const [key, value] of Object.entries(options.params)) {
		if (SENSITIVE_PARAM_KEYS.has(key.toLowerCase()) && value.length > 0) {
			secrets.push(value)
		}
	}
	const isForm = options.encoding === "form"
	const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS)
	const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal])

	const response = await doFetch(options.url, {
		method: "POST",
		headers: { "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json" },
		body: isForm ? new URLSearchParams(options.params).toString() : JSON.stringify(options.params),
		redirect: "error",
		signal
	}).catch((error: unknown) => {
		const detail = redactOauthErrorText(formatTransportError(error), secrets)
		throw new Error(`${options.errorPrefix}: ${detail}`)
	})

	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => undefined)
		throw new Error(`${options.errorPrefix}: unexpected HTTP redirect (${response.status})`)
	}
	if (!response.ok) {
		const detail = redactOauthErrorText(await response.text().catch(() => ""), secrets)
		throw new Error(`${options.errorPrefix} (${response.status}): ${detail}`)
	}
	try {
		return await response.json()
	} catch {
		throw new Error(`${options.errorPrefix}: invalid JSON response`)
	}
}

export { postOauthToken }
