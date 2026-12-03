import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { dirname, join } from "node:path"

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
	const challenge = createHash("sha256").update(verifier).digest("base64url")
	const state = randomBytes(24).toString("base64url")
	return { verifier, challenge, state }
}

/**
 * Deduplicates concurrent async operations by key so only one runs at a time.
 *
 * Used to serialize OAuth token refreshes per account: provider refresh tokens
 * are often single-use/rotating, so two parallel turns refreshing the same
 * account simultaneously would invalidate each other and force re-login.
 */
class SingleFlight<TValue> {
	readonly #inFlight = new Map<string, Promise<TValue>>()

	run(key: string, task: () => Promise<TValue>): Promise<TValue> {
		const existing = this.#inFlight.get(key)
		if (existing !== undefined) {
			return existing
		}
		const promise = task().finally(() => {
			this.#inFlight.delete(key)
		})
		this.#inFlight.set(key, promise)
		return promise
	}
}

/**
 * Atomically writes a JSON file with `0o600` POSIX permissions.
 *
 * Writes to a sibling temp file, locks down permissions, then renames into
 * place so a crash mid-write never corrupts stored credentials and tokens are
 * never briefly world-readable on disk.
 */
async function writePrivateJsonFile(filePath: string, value: unknown): Promise<void> {
	const dir = dirname(filePath)
	await mkdir(dir, { recursive: true })
	const tmpPath = join(dir, `.${randomBytes(8).toString("hex")}.tmp`)
	const payload = `${JSON.stringify(value, undefined, 2)}\n`
	try {
		await writeFile(tmpPath, payload, { mode: 0o600, encoding: "utf8" })
		await chmod(tmpPath, 0o600)
		await rename(tmpPath, filePath)
	} catch (error) {
		await unlink(tmpPath).catch(() => undefined)
		throw error
	}
}

/**
 * Reads and parses a JSON file, returning `undefined` when the file does not exist.
 *
 * Treats `ENOENT` as an uninitialized state rather than an error so callers can
 * check optional credential/cache files without racy `existsSync` pre-checks.
 */
async function readJsonFile(filePath: string): Promise<unknown> {
	try {
		const raw = await readFile(filePath, "utf8")
		const parsed: unknown = JSON.parse(raw)
		return parsed
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
			return undefined
		}
		throw error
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

function tryListen(server: Server, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening)
			reject(error)
		}
		const onListening = () => {
			server.off("error", onError)
			const address = server.address()
			if (address === null || typeof address === "string") {
				reject(new Error("Loopback OAuth server did not bind to a TCP port"))
				return
			}
			resolve(address.port)
		}
		server.once("error", onError)
		server.once("listening", onListening)
		server.listen(port, "127.0.0.1")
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

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;")
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8" })
	res.end(html)
}

function rejectCallbackError(res: ServerResponse, url: URL, reject: (error: Error) => void): boolean {
	const errorParam = url.searchParams.get("error")
	if (errorParam === null) {
		return false
	}
	const detail = url.searchParams.get("error_description") ?? errorParam
	sendHtml(res, 400, `<html><body><h1>Login failed</h1><p>${escapeHtml(detail)}</p></body></html>`)
	reject(new Error(`OAuth login rejected: ${detail}`))
	return true
}

function resolveCallbackCode(res: ServerResponse, url: URL, resolve: (result: LoopbackCallbackResult) => void): void {
	const code = url.searchParams.get("code")
	if (code === null || code.length === 0) {
		res.writeHead(400, { "content-type": "text/plain" }).end("Missing authorization code")
		return
	}
	sendHtml(
		res,
		200,
		"<html><body><h1>Login complete</h1><p>You can close this tab and return to Cantos.</p></body></html>"
	)
	resolve({ code, state: url.searchParams.get("state"), url })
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
		res.writeHead(404).end("Not Found")
		return
	}
	if (!rejectCallbackError(res, url, ctx.reject)) {
		resolveCallbackCode(res, url, ctx.resolve)
	}
}

async function raceCallbackWithTimeout(
	callbackPromise: Promise<LoopbackCallbackResult>,
	timeoutMs: number,
	close: () => Promise<void>
): Promise<LoopbackCallbackResult> {
	const holder: { timer?: ReturnType<typeof setTimeout> } = {}
	try {
		return await Promise.race([
			callbackPromise,
			new Promise<never>((_resolve, reject) => {
				holder.timer = setTimeout(() => reject(new Error("Timed out waiting for OAuth callback")), timeoutMs)
			})
		])
	} finally {
		if (holder.timer !== undefined) {
			clearTimeout(holder.timer)
		}
		await close()
	}
}

function createCallbackDeferred(): {
	promise: Promise<LoopbackCallbackResult>
	resolve: (result: LoopbackCallbackResult) => void
	reject: (error: Error) => void
} {
	const holder: {
		resolve?: (result: LoopbackCallbackResult) => void
		reject?: (error: Error) => void
	} = {}
	const promise = new Promise<LoopbackCallbackResult>((resolve, reject) => {
		holder.resolve = resolve
		holder.reject = reject
	})
	// Prevent unhandledRejection if an error callback arrives before waitForCallback() is called.
	promise.catch(() => undefined)
	return {
		promise,
		resolve: (result) => holder.resolve?.(result),
		reject: (error) => holder.reject?.(error)
	}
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
	preferredPorts: readonly number[] = [0]
): Promise<LoopbackServerHandle> {
	const deferred = createCallbackDeferred()
	const server = createServer((req, res) => {
		handleOauthCallbackRequest(req, res, {
			callbackPath,
			resolve: deferred.resolve,
			reject: deferred.reject
		})
	})

	const boundPort = await bindFirstAvailablePort(server, preferredPorts)
	const close = () =>
		new Promise<void>((resolve) => {
			server.close(() => resolve())
		})

	return {
		port: boundPort,
		redirectUri: `http://127.0.0.1:${boundPort}${callbackPath}`,
		waitForCallback: (timeoutMs = 300_000) => raceCallbackWithTimeout(deferred.promise, timeoutMs, close),
		close
	}
}

export { generatePkce, readJsonFile, SingleFlight, startLoopbackCallbackServer, writePrivateJsonFile }
export type { LoopbackCallbackResult, LoopbackServerHandle, PkcePair }
