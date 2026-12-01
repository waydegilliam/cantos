import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { type CapturedHttpRequest, decodeJsonRequestBody, normalizeCapturedRequest } from "../src/conformance.ts"
import {
	buildCodexCaptureFlags,
	CLAUDE_CAPTURE_FLAGS,
	CLAUDE_MODEL,
	CLAUDE_PROMPT,
	CODEX_MODEL,
	CODEX_PROMPT,
	writeClaudeRoundOne,
	writeClaudeRoundTwo,
	writeCodexRoundOne,
	writeCodexRoundTwo
} from "./upstream-stubs.ts"

/** Golden upstream capture document written to upstream/golden-requests.json. */
interface GoldenRequestsFixture {
	harness: "claude" | "codex"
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

function runCli(
	bin: string,
	args: readonly string[],
	opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] })
		const stdoutChunks: Buffer[] = []
		const stderrChunks: Buffer[] = []
		child.stdout.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk)
		})
		child.stderr.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk)
		})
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
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => {
			chunks.push(chunk)
		})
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

function readCliVersion(bin: string): string {
	try {
		return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
	} catch {
		return "unknown"
	}
}

async function listenLocal(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<{
	server: Server
	port: number
}> {
	const server = createServer((req, res) => {
		void handler(req, res)
	})
	await new Promise<void>((resolveListen) => {
		server.listen(0, "127.0.0.1", resolveListen)
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Failed to bind local capture stub")
	}
	return { server, port: address.port }
}

async function recordRequest(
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

/** Captures a deterministic 2-round Edit tool turn from the locally installed Claude Code CLI. */
function captureClaudeUpstreamRequests(): Promise<GoldenRequestsFixture> {
	return runWithCaptureDirs(
		{ ws: "cantos-claude-ws-", cfg: "cantos-claude-cfg-" },
		async ({ workspaceDir, configDir }) => {
			writeFileSync(join(workspaceDir, "hello.txt"), "hello world\n", "utf8")
			const captured: CapturedHttpRequest[] = []
			const { server, port } = await listenLocal(async (req, res) => {
				if (req.method === "POST" && new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/v1/messages") {
					captured.push(await recordRequest(req, captured.length + 1, { cwd: workspaceDir, configDir }))
					if (captured.length === 1) {
						writeClaudeRoundOne(res, CLAUDE_MODEL, workspaceDir)
					} else {
						writeClaudeRoundTwo(res, CLAUDE_MODEL)
					}
					return
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end("{}")
			})
			try {
				await runCli("claude", CLAUDE_CAPTURE_FLAGS, {
					cwd: workspaceDir,
					env: {
						...process.env,
						ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
						ANTHROPIC_API_KEY: "sk-ant-conformance-dummy",
						CLAUDE_CONFIG_DIR: configDir,
						CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
						DISABLE_TELEMETRY: "1"
					},
					timeoutMs: 30_000
				})
			} finally {
				server.close()
			}
			return {
				harness: "claude",
				cliVersion: readCliVersion("claude"),
				model: CLAUDE_MODEL,
				prompt: CLAUDE_PROMPT,
				captureFlags: [...CLAUDE_CAPTURE_FLAGS],
				requests: captured
			}
		}
	)
}

/** Captures a deterministic 2-round apply_patch tool turn from the locally installed Codex CLI. */
function captureCodexUpstreamRequests(): Promise<GoldenRequestsFixture> {
	return runWithCaptureDirs(
		{ ws: "cantos-codex-ws-", cfg: "cantos-codex-home-" },
		async ({ workspaceDir, configDir }) => {
			writeFileSync(join(workspaceDir, "app.ts"), "export const x = 1\n", "utf8")
			const captured: CapturedHttpRequest[] = []
			const { server, port } = await listenLocal(async (req, res) => {
				const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
				if (req.method === "POST" && (pathname === "/v1/responses" || pathname === "/responses")) {
					captured.push(await recordRequest(req, captured.length + 1, { cwd: workspaceDir, configDir }))
					if (captured.length === 1) {
						writeCodexRoundOne(res)
					} else {
						writeCodexRoundTwo(res)
					}
					return
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end("{}")
			})
			const captureFlags = buildCodexCaptureFlags(port)
			try {
				await runCli("codex", captureFlags, {
					cwd: workspaceDir,
					env: {
						...process.env,
						CODEX_HOME: configDir,
						OPENAI_API_KEY: "sk-conformance-dummy",
						OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`
					},
					timeoutMs: 30_000
				})
			} finally {
				server.close()
			}
			return {
				harness: "codex",
				cliVersion: readCliVersion("codex"),
				model: CODEX_MODEL,
				prompt: CODEX_PROMPT,
				captureFlags: captureFlags.map((flag) => flag.replace(`:${port}`, ":<port>")),
				requests: captured
			}
		}
	)
}

function writeFixture(repoRoot: string, relPath: string, fixture: GoldenRequestsFixture): void {
	const outPath = join(repoRoot, relPath)
	mkdirSync(dirname(outPath), { recursive: true })
	writeFileSync(outPath, `${JSON.stringify(fixture, undefined, 2)}\n`, "utf8")
	console.log(`Captured ${fixture.requests.length} ${fixture.harness} rounds (${fixture.cliVersion}) -> ${outPath}`)
}

async function main(): Promise<void> {
	const target = process.argv[2] ?? "all"
	const repoRoot = resolve(import.meta.dirname, "../../..")
	if (target === "claude" || target === "all") {
		writeFixture(
			repoRoot,
			"packages/harness-claude/upstream/golden-requests.json",
			await captureClaudeUpstreamRequests()
		)
	}
	if (target === "codex" || target === "all") {
		writeFixture(
			repoRoot,
			"packages/harness-codex/upstream/golden-requests.json",
			await captureCodexUpstreamRequests()
		)
	}
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	await main()
}

export { CLAUDE_MODEL, CLAUDE_PROMPT, CODEX_MODEL, CODEX_PROMPT } from "./upstream-stubs.ts"
export { captureClaudeUpstreamRequests, captureCodexUpstreamRequests }
export type { GoldenRequestsFixture }
