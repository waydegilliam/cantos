import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { buffer, text } from "node:stream/consumers"

import { type CapturedHttpRequest, decodeJsonRequestBody, normalizeCapturedRequest } from "./normalize.ts"

/** Upstream request fixture written to a harness package's `upstream/requests.json`. */
interface UpstreamRequestFixture {
	harness: string
	cliVersion: string
	model: string
	prompt: string
	captureFlags: string[]
	requests: CapturedHttpRequest[]
}

interface RunCliOptions {
	cwd: string
	env: NodeJS.ProcessEnv
	timeoutMs: number
}

/**
 * Spawns an upstream CLI process with a hard timeout and captures its stdio.
 *
 * Upstream request parity captures invoke real vendor CLIs against a local stub server;
 * enforcing a timeout prevents a stalled or auth-prompting CLI from hanging CI.
 */
async function runCli(
	bin: string,
	args: readonly string[],
	opts: RunCliOptions
): Promise<{ stdout: string; stderr: string }> {
	const child = spawn(bin, args, {
		cwd: opts.cwd,
		env: opts.env,
		stdio: ["ignore", "pipe", "pipe"],
		signal: AbortSignal.timeout(opts.timeoutMs)
	})
	const [closeArgs, stdout, stderr] = await Promise.all([
		once(child, "close"),
		text(child.stdout),
		text(child.stderr)
	])
	const code: unknown = closeArgs[0]
	if (code !== 0) {
		throw new Error(`${bin} exited with code ${String(code)}\n${stderr}\n${stdout}`)
	}
	return { stdout, stderr }
}

/**
 * Reads `--version` output from an installed CLI binary, returning `"unknown"` on failure.
 *
 * Embeds the exact binary version into `upstream/requests.json` so request parity
 * tests can verify fixtures were captured with the pinned CLI release.
 */
function readCliVersion(bin: string): string {
	try {
		return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
	} catch {
		return "unknown"
	}
}

/**
 * Binds an ephemeral `127.0.0.1` HTTP stub server for capturing upstream CLI traffic.
 *
 * Uses port `0` so parallel harness request parity runs never collide on a fixed port.
 */
async function listenLocal(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<{
	server: Server
	port: number
}> {
	const server = createServer((req, res) => {
		void handler(req, res).catch((error: unknown) => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "text/plain" })
			}
			if (!res.writableEnded) {
				res.end(error instanceof Error ? error.message : String(error))
			}
		})
	})
	const ready = once(server, "listening")
	server.listen(0, "127.0.0.1")
	await ready
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Failed to bind local capture stub")
	}
	return { server, port: address.port }
}

/**
 * Reads, decompresses, and normalizes an incoming HTTP request into a `CapturedHttpRequest`.
 *
 * Applies the same normalization pipeline used by offline request parity comparisons so
 * live-captured requests diff cleanly against committed upstream fixtures.
 */
interface RecordCapturedOptions {
	cwd: string
	configDir: string
	scrubHost?: boolean
	stripText?: readonly string[]
}

async function recordCapturedRequest(
	req: IncomingMessage,
	round: number,
	opts: RecordCapturedOptions
): Promise<CapturedHttpRequest> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1")
	const headers: Record<string, string> = {}
	for (const [key, value] of Object.entries(req.headers)) {
		if (typeof value === "string") {
			headers[key] = value
		} else if (Array.isArray(value)) {
			headers[key] = value.join(", ")
		}
	}
	const body = decodeJsonRequestBody(await buffer(req), headers["content-encoding"])
	return normalizeCapturedRequest(
		{ round, method: req.method ?? "POST", path: `${url.pathname}${url.search}`, headers, body },
		opts
	)
}

/**
 * Runs a capture task inside isolated temporary workspace and config directories.
 *
 * Always cleans up both temp directories in `finally` so failed or aborted CLI
 * captures do not leave behind stray config state.
 */
async function runWithCaptureDirs<TResult>(
	prefixes: { ws: string; cfg: string },
	task: (dirs: { workspaceDir: string; configDir: string }) => Promise<TResult>
): Promise<TResult> {
	const root = tmpdir()
	const workspaceDir = realpathSync(mkdtempSync(join(root, prefixes.ws)))
	const configDir = realpathSync(mkdtempSync(join(root, prefixes.cfg)))
	try {
		return await task({ workspaceDir, configDir })
	} finally {
		rmSync(workspaceDir, { recursive: true, force: true })
		rmSync(configDir, { recursive: true, force: true })
	}
}

/**
 * Writes a complete SSE response from pre-formatted frames and closes the stream.
 *
 * Keeps stub server replies deterministic across upstream CLI captures without
 * duplicating HTTP header boilerplate in every harness capture script.
 */
function writeSseResponse(
	res: ServerResponse,
	frames: readonly string[],
	extraHeaders: Record<string, string> = {}
): void {
	res.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
		...extraHeaders
	}).end(frames.join(""))
}

interface CaptureScriptOptions {
	scriptPath: string
	outPath: string
	capture: () => Promise<UpstreamRequestFixture>
}

/**
 * Executes a harness capture function and persists its upstream request fixture when run directly as a CLI script.
 *
 * Skips execution when the capture module is imported by tests, keeping the
 * entrypoint guard, fixture serialization, and summary logging consistent across harnesses.
 */
async function runCaptureScript(opts: CaptureScriptOptions): Promise<boolean> {
	if (process.argv[1] === undefined || resolve(process.argv[1]) !== resolve(opts.scriptPath)) {
		return false
	}
	const fixture = await opts.capture()
	mkdirSync(dirname(opts.outPath), { recursive: true })
	writeFileSync(opts.outPath, `${JSON.stringify(fixture, undefined, 2)}\n`, "utf8")
	console.log(
		`Captured ${fixture.requests.length} ${fixture.harness} rounds (${fixture.cliVersion}) -> ${opts.outPath}`
	)
	return true
}

/**
 * Reads a pinned tool version from a package `mise.toml` `[tools]` table.
 *
 * Allows harness request parity tests to assert that the runtime wire constant,
 * upstream request fixture, and Mise tool pin stay strictly in sync without adding a
 * TOML parser dependency.
 */
function readMiseToolVersion(miseTomlPath: string, toolName: string): string {
	const raw = readFileSync(miseTomlPath, "utf8")
	const toolsSection = /(?:^|\n)\[tools\](?<section>[\s\S]*?)(?:\n\[|$)/u.exec(raw)?.groups?.section ?? ""
	const escaped = toolName.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
	const match = new RegExp(`^\\s*["']?${escaped}["']?\\s*=\\s*["'](?<version>[^"']+)["']`, "mu").exec(toolsSection)
	const version = match?.groups?.version
	if (version === undefined) {
		throw new Error(`Tool "${toolName}" is not pinned under [tools] in ${miseTomlPath}`)
	}
	return version
}

function headersToRecord(raw: RequestInit["headers"]): Record<string, string> {
	if (raw === undefined) {
		return {}
	}
	if (raw instanceof Headers) {
		return Object.fromEntries(raw.entries())
	}
	if (Array.isArray(raw)) {
		return Object.fromEntries(raw)
	}
	const out: Record<string, string> = {}
	for (const [key, value] of Object.entries(raw)) {
		if (value !== undefined) {
			out[key] = value
		}
	}
	return out
}

interface CapturedFetchRequest {
	url: string
	headers: Record<string, string>
	rawBody: string | Uint8Array | undefined
	normalized: CapturedHttpRequest
}

/**
 * Captures and normalizes an outgoing `fetch(input, init)` call for offline request parity tests.
 *
 * Preserves raw URL, case-sensitive headers, and compressed bytes alongside the
 * normalized `CapturedHttpRequest` so request parity suites can verify both upstream
 * parity and wire-level encoding invariants without duplicating fetch shims.
 */
interface CaptureFetchOptions {
	round: number
	cwd?: string
	scrubHost?: boolean
	stripText?: readonly string[]
}

function captureFetchRequest(
	input: Parameters<typeof fetch>[0],
	init: RequestInit | undefined,
	opts: CaptureFetchOptions
): CapturedFetchRequest {
	const urlStr = input instanceof Request ? input.url : String(input)
	const url = new URL(urlStr)
	const headers = headersToRecord(init?.headers)
	const rawBody = typeof init?.body === "string" || init?.body instanceof Uint8Array ? init.body : undefined
	const body = decodeJsonRequestBody(rawBody, headers["content-encoding"])
	const normalized = normalizeCapturedRequest(
		{
			round: opts.round,
			method: init?.method ?? "POST",
			path: `${url.pathname}${url.search}`,
			headers,
			body
		},
		{ cwd: opts.cwd, scrubHost: opts.scrubHost, stripText: opts.stripText }
	)
	return { url: urlStr, headers, rawBody, normalized }
}

export {
	captureFetchRequest,
	listenLocal,
	readCliVersion,
	readMiseToolVersion,
	recordCapturedRequest,
	runCaptureScript,
	runCli,
	runWithCaptureDirs,
	writeSseResponse
}
export type { UpstreamRequestFixture }
