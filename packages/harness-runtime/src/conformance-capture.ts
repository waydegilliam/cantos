import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { type CapturedHttpRequest, decodeJsonRequestBody, normalizeCapturedRequest } from "./conformance-normalize.ts"

/** Golden upstream capture document written to a harness package's `upstream/golden-requests.json`. */
interface GoldenRequestsFixture {
	harness: string
	cliVersion: string
	model: string
	prompt: string
	captureFlags: string[]
	requests: CapturedHttpRequest[]
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix))
	return realpathSync(dir)
}

function collectStream(stream: NodeJS.ReadableStream): Buffer[] {
	const chunks: Buffer[] = []
	stream.on("data", (chunk: Buffer) => {
		chunks.push(chunk)
	})
	return chunks
}

/**
 * Spawns an upstream CLI process with a hard timeout and captures its stdio.
 *
 * Conformance captures invoke real vendor CLIs against a local stub server;
 * enforcing a timeout prevents a stalled or auth-prompting CLI from hanging CI.
 */
function runCli(
	bin: string,
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] })
		const stdoutChunks = collectStream(child.stdout)
		const stderrChunks = collectStream(child.stderr)
		const timer = setTimeout(() => {
			child.kill("SIGTERM")
			rejectRun(
				new Error(`${bin} timed out after ${opts.timeoutMs}ms\n${Buffer.concat(stderrChunks).toString("utf8")}`)
			)
		}, opts.timeoutMs)
		child.on("error", (err) => {
			clearTimeout(timer)
			rejectRun(err)
		})
		child.on("close", (code) => {
			clearTimeout(timer)
			const stdout = Buffer.concat(stdoutChunks).toString("utf8")
			const stderr = Buffer.concat(stderrChunks).toString("utf8")
			if (code === 0) {
				resolveRun({ stdout, stderr })
			} else {
				rejectRun(new Error(`${bin} exited with code ${String(code)}\n${stderr}\n${stdout}`))
			}
		})
	})
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolveBody, rejectBody) => {
		const chunks = collectStream(req)
		req.on("end", () => resolveBody(Buffer.concat(chunks)))
		req.on("error", rejectBody)
	})
}

function flattenHeaders(raw: IncomingMessage["headers"]): Record<string, string> {
	const out: Record<string, string> = {}
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "string") {
			out[key] = value
		} else if (Array.isArray(value)) {
			out[key] = value.join(", ")
		}
	}
	return out
}

/**
 * Reads `--version` output from an installed CLI binary, returning `"unknown"` on failure.
 *
 * Embeds the exact binary version into `golden-requests.json` so conformance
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
 * Uses port `0` so parallel harness conformance runs never collide on a fixed port.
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
	await new Promise<void>((resolveListen, rejectListen) => {
		const onError = (error: Error) => {
			server.off("listening", onListening)
			rejectListen(error)
		}
		const onListening = () => {
			server.off("error", onError)
			resolveListen()
		}
		server.once("error", onError)
		server.once("listening", onListening)
		server.listen(0, "127.0.0.1")
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Failed to bind local capture stub")
	}
	return { server, port: address.port }
}

/**
 * Reads, decompresses, and normalizes an incoming HTTP request into a `CapturedHttpRequest`.
 *
 * Applies the same normalization pipeline used by offline golden comparisons so
 * live-captured requests diff cleanly against committed fixtures.
 */
async function recordCapturedRequest(
	req: IncomingMessage,
	round: number,
	opts: { cwd: string; configDir: string }
): Promise<CapturedHttpRequest> {
	const url = new URL(req.url ?? "/", "http://127.0.0.1")
	const headers = flattenHeaders(req.headers)
	const body = decodeJsonRequestBody(await readBody(req), headers["content-encoding"])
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
	const workspaceDir = makeTempDir(prefixes.ws)
	const configDir = makeTempDir(prefixes.cfg)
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
	})
	for (const frame of frames) {
		res.write(frame)
	}
	res.end()
}

/**
 * Persists a captured `GoldenRequestsFixture` JSON file, creating parent directories.
 *
 * Writes formatted JSON with a trailing newline so golden fixture diffs stay
 * readable and match `oxfmt` expectations.
 */
function writeGoldenFixture(outPath: string, fixture: GoldenRequestsFixture): void {
	mkdirSync(dirname(outPath), { recursive: true })
	writeFileSync(outPath, `${JSON.stringify(fixture, undefined, 2)}\n`, "utf8")
}

/**
 * Reads a pinned tool version from a package `mise.toml` `[tools]` table.
 *
 * Allows harness conformance tests to assert that the runtime wire constant,
 * golden fixture, and Mise tool pin stay strictly in sync without adding a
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

export {
	listenLocal,
	readCliVersion,
	readMiseToolVersion,
	recordCapturedRequest,
	runCli,
	runWithCaptureDirs,
	writeGoldenFixture,
	writeSseResponse
}
export type { GoldenRequestsFixture }
