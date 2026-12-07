import { hash, randomBytes } from "node:crypto"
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
	const verifier = randomBytes(32).toString("base64url")
	return {
		verifier,
		challenge: hash("sha256", verifier, "base64url"),
		state: randomBytes(24).toString("base64url")
	}
}

interface LoopbackCallbackResult {
	code: string
	state: string | null
	url: URL
}

interface LoopbackServerHandle {
	readonly port: number
	readonly redirectUri: string
	waitForCallback: (timeoutMs?: number) => Promise<LoopbackCallbackResult>
	close: () => Promise<void>
}

const HTML_CONTENT_TYPE = "text/html; charset=utf-8"
const HTML_ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;"
}

function escapeHtml(raw: string): string {
	return raw.replaceAll(/[&<>"']/gu, (ch) => HTML_ESCAPES[ch] ?? ch)
}

function sendResponse(res: ServerResponse, reply: { status: number; body: string; contentType?: string }): void {
	res.writeHead(reply.status, { "content-type": reply.contentType ?? "text/plain", connection: "close" }).end(
		reply.body
	)
}

async function tryListen(server: Server, port: number): Promise<number> {
	const ready = once(server, "listening")
	server.listen(port, "127.0.0.1")
	await ready
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Loopback OAuth server did not bind to a TCP port")
	}
	return address.port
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

function handleOauthCallbackRequest(
	req: IncomingMessage,
	res: ServerResponse,
	ctx: {
		callbackPath: string
		resolve: (result: LoopbackCallbackResult) => void
		reject: (error: Error) => void
	}
): void {
	const url = new URL(req.url ?? "/", "http://127.0.0.1")
	if (url.pathname !== ctx.callbackPath) {
		sendResponse(res, { status: 404, body: "Not Found" })
		return
	}
	const errorParam = url.searchParams.get("error")
	if (errorParam !== null) {
		const detail = url.searchParams.get("error_description") ?? errorParam
		sendResponse(res, {
			status: 400,
			body: `<html><body><h1>Login failed</h1><p>${escapeHtml(detail)}</p></body></html>`,
			contentType: HTML_CONTENT_TYPE
		})
		ctx.reject(new Error(`OAuth login rejected: ${detail}`))
		return
	}
	const code = url.searchParams.get("code")
	if (code === null || code.length === 0) {
		sendResponse(res, { status: 400, body: "Missing authorization code" })
		return
	}
	sendResponse(res, {
		status: 200,
		body: "<html><body><h1>Login complete</h1><p>You can close this tab and return to Cantos.</p></body></html>",
		contentType: HTML_CONTENT_TYPE
	})
	ctx.resolve({ code, state: url.searchParams.get("state"), url })
}

/**
 * Starts a `127.0.0.1` OAuth callback listener, trying preferred ports before
 * falling back to an OS-assigned ephemeral port.
 *
 * Provider OAuth clients (such as OpenAI's Codex CLI client) allowlist specific
 * localhost ports (`1455`, `1457`), so trying them in order avoids redirect URI
 * mismatches while still working if one port is already busy.
 *
 * @param preferredPorts - Ordered ports to try before falling back to port `0`.
 */
async function startLoopbackCallbackServer(
	callbackPath: string,
	preferredPorts: readonly number[] = []
): Promise<LoopbackServerHandle> {
	const server = createServer()
	const callbackPromise = new Promise<LoopbackCallbackResult>((resolve, reject) => {
		server.on("request", (req, res) => {
			handleOauthCallbackRequest(req, res, { callbackPath, resolve, reject })
		})
		server.once("close", () => reject(new Error("OAuth loopback server closed")))
	})
	// Prevent unhandledRejection if an error callback arrives before waitForCallback() is called.
	callbackPromise.catch(() => undefined)

	const port = await bindFirstAvailablePort(server, preferredPorts)
	const closeState: { promise?: Promise<void> } = {}
	const close = (): Promise<void> => {
		if (closeState.promise === undefined) {
			closeState.promise = once(server, "close").then(() => undefined)
			server.close()
			server.closeIdleConnections()
		}
		return closeState.promise
	}

	const waitForCallback = async (timeoutMs = 300_000): Promise<LoopbackCallbackResult> => {
		const ac = new AbortController()
		try {
			return await Promise.race([
				callbackPromise,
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
export type { LoopbackCallbackResult, LoopbackServerHandle, PkcePair }
