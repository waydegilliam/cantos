import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { type CapturedHttpRequest, decodeJsonRequestBody, normalizeCapturedRequest } from "../src/conformance.ts"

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
		const child = spawn(bin, args, {
			cwd: opts.cwd,
			env: opts.env,
			stdio: ["ignore", "pipe", "pipe"]
		})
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

/** Golden upstream capture document written to upstream/golden-requests.json. */
interface GoldenRequestsFixture {
	harness: "claude" | "codex"
	cliVersion: string
	model: string
	prompt: string
	captureFlags: string[]
	requests: CapturedHttpRequest[]
}

const CLAUDE_MODEL = "claude-opus-5-5"
const CLAUDE_PROMPT = "Change world to cantos in hello.txt"
const CODEX_MODEL = "gpt-6.2-sol"
const CODEX_PROMPT = "Change x to 2 in app.ts"

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolveBody, rejectBody) => {
		const chunks: Buffer[] = []
		req.on("data", (chunk: Buffer) => {
			chunks.push(chunk)
		})
		req.on("end", () => {
			resolveBody(Buffer.concat(chunks))
		})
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

function writeSse(res: ServerResponse, frames: readonly string[], extraHeaders: Record<string, string> = {}): void {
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

function readCliVersion(bin: string): string {
	try {
		return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim()
	} catch {
		return "unknown"
	}
}

/** Captures a deterministic 2-round Edit tool turn from the locally installed Claude Code CLI. */
async function captureClaudeUpstreamRequests(): Promise<GoldenRequestsFixture> {
	const workspaceDir = makeTempDir("cantos-claude-ws-")
	const configDir = makeTempDir("cantos-claude-cfg-")
	writeFileSync(join(workspaceDir, "hello.txt"), "hello world\n", "utf8")

	const captured: CapturedHttpRequest[] = []
	let round = 0

	const handleClaudeRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1")
		const rawBody = await readBody(req)
		const headers = flattenHeaders(req.headers)

		if (req.method === "POST" && url.pathname === "/v1/messages") {
			round += 1
			const body = decodeJsonRequestBody(rawBody, headers["content-encoding"])
			captured.push(
				normalizeCapturedRequest(
					{
						round,
						method: req.method,
						path: `${url.pathname}${url.search}`,
						headers,
						body
					},
					{ cwd: workspaceDir, configDir }
				)
			)

			if (round === 1) {
				const editInput = JSON.stringify({
					file_path: join(workspaceDir, "hello.txt"),
					old_string: "world",
					new_string: "cantos"
				})
				writeSse(res, [
					`event: message_start\ndata: ${JSON.stringify({
						type: "message_start",
						message: {
							id: "msg_conformance_1",
							type: "message",
							role: "assistant",
							model: CLAUDE_MODEL,
							content: [],
							usage: { input_tokens: 100, output_tokens: 1 }
						}
					})}\n\n`,
					`event: content_block_start\ndata: ${JSON.stringify({
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "toolu_conformance_1", name: "Edit", input: {} }
					})}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: editInput }
					})}\n\n`,
					`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({
						type: "message_delta",
						delta: { stop_reason: "tool_use" },
						usage: { output_tokens: 25 }
					})}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
				])
				return
			}

			writeSse(res, [
				`event: message_start\ndata: ${JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_conformance_2",
						type: "message",
						role: "assistant",
						model: CLAUDE_MODEL,
						content: [],
						usage: { input_tokens: 140, output_tokens: 1 }
					}
				})}\n\n`,
				`event: content_block_start\ndata: ${JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" }
				})}\n\n`,
				`event: content_block_delta\ndata: ${JSON.stringify({
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "Updated hello.txt." }
				})}\n\n`,
				`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
				`event: message_delta\ndata: ${JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { output_tokens: 10 }
				})}\n\n`,
				`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
			])
			return
		}

		res.writeHead(200, { "content-type": "application/json" })
		res.end("{}")
	}

	const server = createServer((req, res) => {
		void handleClaudeRequest(req, res)
	})

	await new Promise<void>((resolveListen) => {
		server.listen(0, "127.0.0.1", resolveListen)
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Failed to bind local Claude capture stub")
	}

	const captureFlags = [
		"-p",
		CLAUDE_PROMPT,
		"--model",
		CLAUDE_MODEL,
		"--no-session-persistence",
		"--setting-sources",
		"",
		"--strict-mcp-config",
		"--no-chrome",
		"--disable-slash-commands",
		"--exclude-dynamic-system-prompt-sections",
		"--dangerously-skip-permissions",
		"--tools",
		"Bash,Read,Edit,Write"
	]

	try {
		await runCli("claude", captureFlags, {
			cwd: workspaceDir,
			env: {
				...process.env,
				ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
				ANTHROPIC_API_KEY: "sk-ant-conformance-dummy",
				CLAUDE_CONFIG_DIR: configDir,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				DISABLE_TELEMETRY: "1"
			},
			timeoutMs: 30_000
		})
	} finally {
		server.close()
		rmSync(workspaceDir, { recursive: true, force: true })
		rmSync(configDir, { recursive: true, force: true })
	}

	return {
		harness: "claude",
		cliVersion: readCliVersion("claude"),
		model: CLAUDE_MODEL,
		prompt: CLAUDE_PROMPT,
		captureFlags,
		requests: captured
	}
}

/** Captures a deterministic 2-round apply_patch tool turn from the locally installed Codex CLI. */
async function captureCodexUpstreamRequests(): Promise<GoldenRequestsFixture> {
	const workspaceDir = makeTempDir("cantos-codex-ws-")
	const codexHome = makeTempDir("cantos-codex-home-")
	writeFileSync(join(workspaceDir, "app.ts"), "export const x = 1\n", "utf8")

	const captured: CapturedHttpRequest[] = []
	let round = 0

	const handleCodexRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1")
		const rawBody = await readBody(req)
		const headers = flattenHeaders(req.headers)

		if (req.method === "POST" && (url.pathname === "/v1/responses" || url.pathname === "/responses")) {
			round += 1
			const body = decodeJsonRequestBody(rawBody, headers["content-encoding"])
			captured.push(
				normalizeCapturedRequest(
					{
						round,
						method: req.method,
						path: `${url.pathname}${url.search}`,
						headers,
						body
					},
					{ cwd: workspaceDir, configDir: codexHome }
				)
			)

			if (round === 1) {
				const patch = [
					"*** Begin Patch",
					"*** Update File: app.ts",
					"@@",
					"-export const x = 1",
					"+export const x = 2",
					"*** End Patch"
				].join("\n")
				const callItem = {
					id: "fc_conformance_1",
					type: "custom_tool_call",
					call_id: "call_conformance_1",
					name: "apply_patch",
					input: patch,
					status: "completed"
				}
				writeSse(
					res,
					[
						`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_conformance_1", status: "in_progress" } })}\n\n`,
						`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: callItem })}\n\n`,
						`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: callItem })}\n\n`,
						`data: ${JSON.stringify({
							type: "response.completed",
							response: {
								id: "resp_conformance_1",
								status: "completed",
								output: [callItem],
								usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 }
							}
						})}\n\n`
					],
					{ "x-codex-turn-state": "ts_conformance_1" }
				)
				return
			}

			const msgItem = {
				id: "msg_conformance_2",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Patched app.ts." }]
			}
			writeSse(res, [
				`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_conformance_2", status: "in_progress" } })}\n\n`,
				`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: msgItem })}\n\n`,
				`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_conformance_2", output_index: 0, content_index: 0, delta: "Patched app.ts." })}\n\n`,
				`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: msgItem })}\n\n`,
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						id: "resp_conformance_2",
						status: "completed",
						output: [msgItem],
						usage: { input_tokens: 110, output_tokens: 8, total_tokens: 118 }
					}
				})}\n\n`
			])
			return
		}

		res.writeHead(200, { "content-type": "application/json" })
		res.end("{}")
	}

	const server = createServer((req, res) => {
		void handleCodexRequest(req, res)
	})

	await new Promise<void>((resolveListen) => {
		server.listen(0, "127.0.0.1", resolveListen)
	})
	const address = server.address()
	if (address === null || typeof address === "string") {
		throw new Error("Failed to bind local Codex capture stub")
	}

	const captureFlags = [
		"exec",
		"--skip-git-repo-check",
		"--dangerously-bypass-approvals-and-sandbox",
		"-m",
		CODEX_MODEL,
		"-c",
		`openai_base_url="http://127.0.0.1:${address.port}/v1"`,
		"-c",
		"features.responses_websockets=false",
		"-c",
		"features.responses_websockets_v2=false",
		CODEX_PROMPT
	]

	try {
		await runCli("codex", captureFlags, {
			cwd: workspaceDir,
			env: {
				...process.env,
				CODEX_HOME: codexHome,
				OPENAI_API_KEY: "sk-conformance-dummy",
				OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`
			},
			timeoutMs: 30_000
		})
	} finally {
		server.close()
		rmSync(workspaceDir, { recursive: true, force: true })
		rmSync(codexHome, { recursive: true, force: true })
	}

	return {
		harness: "codex",
		cliVersion: readCliVersion("codex"),
		model: CODEX_MODEL,
		prompt: CODEX_PROMPT,
		captureFlags: captureFlags.map((flag) => flag.replace(`:${address.port}`, ":<port>")),
		requests: captured
	}
}

async function main(): Promise<void> {
	const target = process.argv[2] ?? "all"
	const repoRoot = resolve(import.meta.dirname, "../../..")

	if (target === "claude" || target === "all") {
		const fixture = await captureClaudeUpstreamRequests()
		const outPath = join(repoRoot, "packages/harness-claude/upstream/golden-requests.json")
		mkdirSync(dirname(outPath), { recursive: true })
		writeFileSync(outPath, `${JSON.stringify(fixture, undefined, 2)}\n`, "utf8")
		console.log(`Captured ${fixture.requests.length} Claude rounds (${fixture.cliVersion}) -> ${outPath}`)
	}

	if (target === "codex" || target === "all") {
		const fixture = await captureCodexUpstreamRequests()
		const outPath = join(repoRoot, "packages/harness-codex/upstream/golden-requests.json")
		mkdirSync(dirname(outPath), { recursive: true })
		writeFileSync(outPath, `${JSON.stringify(fixture, undefined, 2)}\n`, "utf8")
		console.log(`Captured ${fixture.requests.length} Codex rounds (${fixture.cliVersion}) -> ${outPath}`)
	}
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename
if (isMain) {
	await main()
}

export {
	captureClaudeUpstreamRequests,
	captureCodexUpstreamRequests,
	CLAUDE_MODEL,
	CLAUDE_PROMPT,
	CODEX_MODEL,
	CODEX_PROMPT
}
export type { GoldenRequestsFixture }
