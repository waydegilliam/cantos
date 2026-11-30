import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { dirname, join } from "node:path"

/** PKCE S256 verifier, challenge, and state tuple for OAuth 2.0 login flows. */
interface PkcePair {
	verifier: string
	challenge: string
	state: string
}

/** Generates a cryptographically random PKCE S256 verifier, challenge, and state. */
function generatePkce(): PkcePair {
	const verifier = randomBytes(32).toString("base64url")
	const challenge = createHash("sha256").update(verifier).digest("base64url")
	const state = randomBytes(24).toString("base64url")
	return { verifier, challenge, state }
}

/** Deduplicates concurrent async operations (such as OAuth token refreshes) per key. */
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

/** Writes a secret JSON credential file atomically with 0o600 permissions on POSIX. */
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

/** Reads and parses a JSON file, returning undefined if the file does not exist. */
async function readJsonFile<TValue>(filePath: string): Promise<TValue | undefined> {
	try {
		const raw = await readFile(filePath, "utf8")
		return JSON.parse(raw) as TValue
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

/** Starts a localhost OAuth callback listener trying preferred ports before falling back to an ephemeral port. */
async function startLoopbackCallbackServer(
	callbackPath: string,
	preferredPorts: readonly number[] = [0]
): Promise<LoopbackServerHandle> {
	let resolveCallback: ((result: LoopbackCallbackResult) => void) | undefined
	let rejectCallback: ((error: Error) => void) | undefined

	const callbackPromise = new Promise<LoopbackCallbackResult>((resolve, reject) => {
		resolveCallback = resolve
		rejectCallback = reject
	})

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1")
		if (url.pathname !== callbackPath) {
			res.writeHead(404)
			res.end("Not Found")
			return
		}
		const errorParam = url.searchParams.get("error")
		if (errorParam !== null) {
			const detail = url.searchParams.get("error_description") ?? errorParam
			res.writeHead(400, { "content-type": "text/html; charset=utf-8" })
			res.end(`<html><body><h1>Login failed</h1><p>${detail}</p></body></html>`)
			rejectCallback?.(new Error(`OAuth login rejected: ${detail}`))
			return
		}
		const code = url.searchParams.get("code")
		if (code === null || code.length === 0) {
			res.writeHead(400, { "content-type": "text/plain" })
			res.end("Missing authorization code")
			return
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
		res.end("<html><body><h1>Login complete</h1><p>You can close this tab and return to Cantos.</p></body></html>")
		resolveCallback?.({ code, state: url.searchParams.get("state"), url })
	})

	let boundPort: number | undefined
	for (const candidate of preferredPorts) {
		try {
			boundPort = await tryListen(server, candidate)
			break
		} catch {
			// Try next preferred port.
		}
	}
	boundPort ??= await tryListen(server, 0)

	const close = () =>
		new Promise<void>((resolve) => {
			server.close(() => resolve())
		})

	return {
		port: boundPort,
		redirectUri: `http://127.0.0.1:${boundPort}${callbackPath}`,
		async waitForCallback(timeoutMs = 300_000) {
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				return await Promise.race([
					callbackPromise,
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => reject(new Error("Timed out waiting for OAuth callback")), timeoutMs)
					})
				])
			} finally {
				if (timer !== undefined) {
					clearTimeout(timer)
				}
				await close()
			}
		},
		close
	}
}

export { generatePkce, readJsonFile, SingleFlight, startLoopbackCallbackServer, writePrivateJsonFile }
export type { LoopbackCallbackResult, LoopbackServerHandle, PkcePair }
