import { hash, randomBytes, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { setTimeout as delay } from "node:timers/promises"

/** PKCE S256 verifier, challenge, and state tuple for OAuth 2.0 login flows. */
interface PkcePair {
	verifier: string
	challenge: string
	state: string
}

/**
 * Generates a cryptographically random PKCE S256 verifier, challenge, and state.
 *
 * Both Claude and ChatGPT subscription OAuth flows are public clients without a
 * static client secret, so PKCE S256 is required to bind the authorization code
 * exchange to the login session that initiated it.
 */
function generatePkce(): PkcePair {
	const verifier = randomBytes(64).toString("base64url")
	return {
		verifier,
		challenge: hash("sha256", verifier, "base64url"),
		state: randomBytes(32).toString("base64url")
	}
}

interface LoopbackCallbackResult {
	code: string
	state: string
}

interface LoopbackServerOptions {
	callbackPath: string
	expectedState: string
	preferredPorts?: readonly number[]
	/** Auto-closes the server if `waitForCallback()` is never invoked (default: 300,000 ms). */
	idleTimeoutMs?: number
}

interface LoopbackServerHandle {
	readonly port: number
	readonly redirectUri: string
	waitForCallback: (timeoutMs?: number) => Promise<LoopbackCallbackResult>
	close: () => Promise<void>
}

interface CallbackContext {
	callbackPath: string
	expectedState: string
	port: number
	state: { settled: boolean }
	resolve: (result: LoopbackCallbackResult) => void
	reject: (error: Error) => void
}

const DEFAULT_TIMEOUT_MS = 300_000
const MAX_TIMEOUT_MS = 2_147_483_647
const CLOSE_GRACE_MS = 100
const MAX_ERROR_DETAIL_LENGTH = 200
const HTML_CONTENT_TYPE = "text/html; charset=utf-8"
const SUCCESS_HTML =
	"<html><body><h1>Login complete</h1><p>You can close this tab and return to Cantos.</p></body></html>"
const ERROR_HTML =
	"<html><body><h1>Sign-in failed</h1><p>You can close this tab and return to Cantos.</p></body></html>"
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"cache-control": "no-store",
	"content-security-policy": "default-src 'none'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff"
}

function assertPositiveTimeout(timeoutMs: number, label: string): void {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new RangeError(`${label} must be a positive finite number <= ${MAX_TIMEOUT_MS}`)
	}
}

function sendResponse(
	res: ServerResponse,
	reply: { status: number; body: string; contentType?: string; extraHeaders?: Record<string, string> },
	onFinished?: () => void
): void {
	res.writeHead(reply.status, {
		...SECURITY_HEADERS,
		"content-type": reply.contentType ?? "text/plain; charset=utf-8",
		connection: "close",
		...reply.extraHeaders
	})
	if (onFinished !== undefined) {
		res.once("close", onFinished)
	}
	res.end(reply.body)
}

function tryListen(server: Server, port: number): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const onError = (error: Error): void => {
			server.off("listening", onListening)
			reject(error)
		}
		const onListening = (): void => {
			server.off("error", onError)
			const address = server.address()
			if (address === null || typeof address === "string") {
				server.close()
				reject(new Error("Loopback OAuth server did not bind to a TCP port"))
				return
			}
			resolve(address.port)
		}
		server.once("error", onError)
		server.once("listening", onListening)
		try {
			server.listen(port, "127.0.0.1")
		} catch (error) {
			server.off("error", onError)
			server.off("listening", onListening)
			reject(error instanceof Error ? error : new Error(String(error)))
		}
	})
}

async function bindFirstAvailablePort(server: Server, preferredPorts: readonly number[]): Promise<number> {
	for (const candidate of preferredPorts) {
		try {
			return await tryListen(server, candidate)
		} catch {
			// Try next preferred port.
		}
	}
	return tryListen(server, 0)
}

function validateCallbackRequest(
	req: IncomingMessage,
	res: ServerResponse,
	ctx: Pick<CallbackContext, "callbackPath" | "expectedState" | "port">
): URL | undefined {
	if (req.method !== "GET") {
		sendResponse(res, { status: 405, body: "Method Not Allowed", extraHeaders: { allow: "GET" } })
		return undefined
	}
	const host = req.headers.host?.toLowerCase()
	if (host !== `127.0.0.1:${ctx.port}` && host !== `localhost:${ctx.port}`) {
		sendResponse(res, { status: 403, body: "Forbidden" })
		return undefined
	}
	const rawUrl = req.url ?? "/"
	const expectedOrigin = `http://127.0.0.1:${ctx.port}`
	const url =
		rawUrl.startsWith("/") && !rawUrl.startsWith("//") && !rawUrl.startsWith("/\\")
			? URL.parse(rawUrl, expectedOrigin)
			: undefined
	if (url?.origin !== expectedOrigin) {
		sendResponse(res, { status: 400, body: "Invalid request URL" })
		return undefined
	}
	if (url.pathname !== ctx.callbackPath) {
		sendResponse(res, { status: 404, body: "Not Found" })
		return undefined
	}
	const actualState = url.searchParams.get("state")
	const actualBytes = actualState === null ? undefined : Buffer.from(actualState, "utf8")
	const expectedBytes = Buffer.from(ctx.expectedState, "utf8")
	if (actualBytes?.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
		sendResponse(res, { status: 400, body: "Invalid OAuth state" })
		return undefined
	}
	return url
}

function handleOauthCallbackRequest(req: IncomingMessage, res: ServerResponse, ctx: CallbackContext): void {
	const url = validateCallbackRequest(req, res, ctx)
	if (url === undefined) {
		return
	}
	if (ctx.state.settled) {
		sendResponse(res, { status: 409, body: "OAuth callback already handled" })
		return
	}
	const errorParam = url.searchParams.get("error")
	if (errorParam !== null) {
		ctx.state.settled = true
		const detail = (url.searchParams.get("error_description") ?? errorParam)
			.replaceAll(/\p{Cc}/gu, " ")
			.trim()
			.slice(0, MAX_ERROR_DETAIL_LENGTH)
		sendResponse(res, { status: 400, body: ERROR_HTML, contentType: HTML_CONTENT_TYPE }, () =>
			ctx.reject(new Error(`OAuth login rejected: ${detail}`))
		)
		return
	}
	const code = url.searchParams.get("code")
	if (code === null || code.length === 0) {
		ctx.state.settled = true
		sendResponse(res, { status: 400, body: ERROR_HTML, contentType: HTML_CONTENT_TYPE }, () =>
			ctx.reject(new Error("OAuth callback missing authorization code"))
		)
		return
	}
	ctx.state.settled = true
	sendResponse(res, { status: 200, body: SUCCESS_HTML, contentType: HTML_CONTENT_TYPE }, () =>
		ctx.resolve({ code, state: ctx.expectedState })
	)
}

function createServerCloser(server: Server, onBeforeClose: () => void): () => Promise<void> {
	const closeState: { promise?: Promise<void> } = {}
	return () => {
		onBeforeClose()
		if (closeState.promise === undefined) {
			if (server.listening) {
				const forceTimer = globalThis.setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS)
				forceTimer.unref()
				closeState.promise = once(server, "close").then(() => clearTimeout(forceTimer))
				server.close()
				server.closeIdleConnections()
			} else {
				closeState.promise = Promise.resolve()
			}
		}
		return closeState.promise
	}
}

function attachCallbackPromise(
	server: Server,
	opts: { callbackPath: string; expectedState: string }
): { promise: Promise<LoopbackCallbackResult>; fail: (error: Error) => void } {
	const state = { settled: false }
	const hooks: { fail?: (error: Error) => void } = {}
	const promise = new Promise<LoopbackCallbackResult>((resolve, reject) => {
		hooks.fail = reject
		server.on("request", (req, res) => {
			const address = server.address()
			const port = address !== null && typeof address !== "string" ? address.port : 0
			handleOauthCallbackRequest(req, res, { ...opts, port, state, resolve, reject })
		})
	})
	promise.catch(() => undefined)
	return { promise, fail: (error) => hooks.fail?.(error) }
}

/**
 * Starts a `127.0.0.1` OAuth callback listener, trying preferred ports before
 * falling back to an OS-assigned ephemeral port.
 *
 * Enforces `GET`, loopback `Host` validation, and constant-time `expectedState`
 * verification before settling so unauthenticated local or cross-site requests
 * cannot poison or abort an in-progress login.
 */
async function startLoopbackCallbackServer(options: LoopbackServerOptions): Promise<LoopbackServerHandle> {
	const { callbackPath, expectedState, preferredPorts = [], idleTimeoutMs = DEFAULT_TIMEOUT_MS } = options
	if (!callbackPath.startsWith("/") || callbackPath.startsWith("//") || /[?#]/u.test(callbackPath)) {
		throw new Error("OAuth callbackPath must start with '/' and contain no query or fragment")
	}
	if (expectedState.length === 0) {
		throw new Error("OAuth expectedState must be non-empty")
	}
	assertPositiveTimeout(idleTimeoutMs, "idleTimeoutMs")

	const server = createServer()
	const timerState: { idleTimer?: NodeJS.Timeout } = {}
	const close = createServerCloser(server, () => clearTimeout(timerState.idleTimer))
	const callback = attachCallbackPromise(server, { callbackPath, expectedState })
	const port = await bindFirstAvailablePort(server, preferredPorts)
	server.on("error", (error) => {
		callback.fail(error)
		void close()
	})
	server.once("close", () => callback.fail(new Error("OAuth loopback server closed")))
	timerState.idleTimer = globalThis.setTimeout(() => void close(), idleTimeoutMs)
	timerState.idleTimer.unref()

	const waitForCallback = async (timeoutMs = DEFAULT_TIMEOUT_MS): Promise<LoopbackCallbackResult> => {
		assertPositiveTimeout(timeoutMs, "timeoutMs")
		clearTimeout(timerState.idleTimer)
		const ac = new AbortController()
		try {
			return await Promise.race([
				callback.promise,
				delay(timeoutMs, undefined, { signal: ac.signal }).then(() => {
					throw new Error("Timed out waiting for OAuth callback")
				})
			])
		} finally {
			ac.abort()
			await close()
		}
	}

	return { port, redirectUri: `http://127.0.0.1:${port}${callbackPath}`, waitForCallback, close }
}

export { generatePkce, startLoopbackCallbackServer }
