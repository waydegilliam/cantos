import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import {
	type CapturedHttpRequest,
	isPlainRecord,
	listenLocal,
	readCliVersion,
	recordCapturedRequest,
	runCli,
	runWithCaptureDirs,
	writeSseResponse
} from "./index.ts"

const CLAUDE_PARITY_PROMPT = "Run the steps."
const CLAUDE_PARITY_TOOLS = "Bash,Read,Edit,Write"
const BASH_PLATFORM_PATH = resolve(import.meta.dirname, "../../packages/harness-claude/prompts/bash-platform.json")

/** Reads macOS-only Bash tool notices from the pinned `prompts/bash-platform.json` artifact. */
function readDarwinBashNotices(): readonly string[] {
	const parsed: unknown = JSON.parse(readFileSync(BASH_PLATFORM_PATH, "utf8"))
	if (!isPlainRecord(parsed) || !isPlainRecord(parsed.darwin)) {
		throw new TypeError("prompts/bash-platform.json must contain a darwin object")
	}
	const { heredoc, containers } = parsed.darwin
	if (typeof heredoc !== "string" || typeof containers !== "string") {
		throw new TypeError("prompts/bash-platform.json darwin notices must be strings")
	}
	return [heredoc, containers]
}

const CLAUDE_PARITY_FILES: Readonly<Record<string, string>> = {
	"a.txt": "hello\n",
	"c.txt": "x\n"
}

const CLAUDE_PARITY_SCRIPT: readonly (readonly [string, Record<string, unknown>])[] = [
	["Bash", { command: "echo hi", description: "Print hi" }],
	["Bash", { command: "true", description: "No output" }],
	["Read", { file_path: "<cwd>/a.txt" }],
	["Edit", { file_path: "<cwd>/a.txt", old_string: "hello", new_string: "bye" }],
	["Edit", { file_path: "<cwd>/c.txt", old_string: "x", new_string: "y" }],
	["Edit", { file_path: "<cwd>/c.txt", old_string: "nonexistent", new_string: "z" }],
	["Bash", { command: "cd sub && pwd", description: "Enter sub" }],
	["Bash", { command: "pwd", description: "Show directory" }],
	["Bash", { command: "cd /tmp && pwd", description: "Leave workspace" }],
	["Bash", { command: "exit 3", description: "Fail" }],
	["Write", { file_path: "<cwd>/b.txt", content: "new\n" }],
	["Write", { file_path: "<cwd>/b.txt", content: "updated\n" }]
]

const CLAUDE_PARITY_MODELS: readonly { readonly model: string; readonly steps: boolean }[] = [
	{ model: "claude-opus-5-5", steps: true },
	{ model: "claude-fable-5-2", steps: false },
	{ model: "claude-sonnet-5-5", steps: false },
	{ model: "claude-haiku-5-5", steps: false }
]

type ClaudeStubBlock =
	| { type: "text"; text: string }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }

interface ClaudeSseReplyOptions {
	model: string
	blocks: readonly ClaudeStubBlock[]
	stopReason: "tool_use" | "end_turn"
	counter: number
}

interface ClaudeModelCapture {
	steps: boolean
	requests: CapturedHttpRequest[]
}

/** Multi-model upstream request parity fixture written to `packages/harness-claude/upstream/requests.json`. */
interface ClaudeParityFixture {
	harness: "claude"
	cliVersion: string
	prompt: string
	tools: string
	files: Record<string, string>
	script: [string, Record<string, unknown>][]
	models: Record<string, ClaudeModelCapture>
}

const JSON_NULL: unknown = JSON.parse("null")

function claudeFrame(event: string, data: Record<string, unknown>): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** Builds deterministic Anthropic Messages SSE frames for a stubbed assistant turn. */
function buildClaudeSseFrames(opts: ClaudeSseReplyOptions): string[] {
	const frames: string[] = [
		claudeFrame("message_start", {
			type: "message_start",
			message: {
				id: `msg_${String(opts.counter).padStart(3, "0")}`,
				type: "message",
				role: "assistant",
				model: opts.model,
				content: [],
				stop_reason: JSON_NULL,
				stop_sequence: JSON_NULL,
				usage: { input_tokens: 100, output_tokens: 1 }
			}
		})
	]
	for (const [index, block] of opts.blocks.entries()) {
		if (block.type === "text") {
			frames.push(
				claudeFrame("content_block_start", {
					type: "content_block_start",
					index,
					content_block: { type: "text", text: "" }
				}),
				claudeFrame("content_block_delta", {
					type: "content_block_delta",
					index,
					delta: { type: "text_delta", text: block.text }
				}),
				claudeFrame("content_block_stop", { type: "content_block_stop", index })
			)
		} else {
			frames.push(
				claudeFrame("content_block_start", {
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: block.id, name: block.name, input: {} }
				}),
				claudeFrame("content_block_delta", {
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
				}),
				claudeFrame("content_block_stop", { type: "content_block_stop", index })
			)
		}
	}
	frames.push(
		claudeFrame("message_delta", {
			type: "message_delta",
			delta: { stop_reason: opts.stopReason, stop_sequence: JSON_NULL },
			usage: { output_tokens: 10 }
		}),
		claudeFrame("message_stop", { type: "message_stop" })
	)
	return frames
}

/** Seeds an isolated temporary git repository matching the parity fixture workspace. */
function seedParityGitWorkspace(workspaceDir: string): void {
	mkdirSync(join(workspaceDir, "sub"), { recursive: true })
	for (const [name, content] of Object.entries(CLAUDE_PARITY_FILES)) {
		writeFileSync(join(workspaceDir, name), content, "utf8")
	}
	const gitEnv: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1"
	}
	execFileSync("git", ["init", "-q", "-b", "master"], { cwd: workspaceDir, env: gitEnv })
	execFileSync("git", ["add", "-A"], { cwd: workspaceDir, env: gitEnv })
	execFileSync("git", ["-c", "user.name=parity", "-c", "user.email=parity@example.com", "commit", "-qm", "init"], {
		cwd: workspaceDir,
		env: gitEnv
	})
}

/** Resolves step `index` of the parity tool script against `workspaceDir`. */
function resolveParityStep(
	index: number,
	workspaceDir: string
): { name: string; input: Record<string, unknown> } | undefined {
	const entry = CLAUDE_PARITY_SCRIPT[index]
	if (entry === undefined) {
		return undefined
	}
	const [name, rawInput] = entry
	const input: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(rawInput)) {
		input[key] = typeof value === "string" ? value.replaceAll("<cwd>", workspaceDir) : value
	}
	return { name, input }
}

/** Counts how many `tool_use` blocks appear in prior assistant messages of a Messages request body. */
function countPriorToolUses(body: Record<string, unknown>): number {
	const { messages } = body
	if (!Array.isArray(messages)) {
		return 0
	}
	let count = 0
	for (const msg of messages) {
		if (isPlainRecord(msg) && msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (isPlainRecord(block) && block.type === "tool_use") {
					count += 1
				}
			}
		}
	}
	return count
}

function captureSingleModel(model: string, runSteps: boolean): Promise<CapturedHttpRequest[]> {
	return runWithCaptureDirs(
		{ ws: "cantos-claude-ws-", cfg: "cantos-claude-cfg-" },
		async ({ workspaceDir, configDir }) => {
			seedParityGitWorkspace(workspaceDir)
			const stripText = readDarwinBashNotices()
			const captured: CapturedHttpRequest[] = []
			const { server, port } = await listenLocal(async (req, res) => {
				const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
				if (req.method === "POST" && pathname === "/v1/messages") {
					const recorded = await recordCapturedRequest(req, captured.length + 1, {
						cwd: workspaceDir,
						configDir,
						scrubHost: true,
						stripText
					})
					captured.push(recorded)
					const stepIndex = countPriorToolUses(recorded.body)
					const step = runSteps ? resolveParityStep(stepIndex, workspaceDir) : undefined
					const frames =
						step === undefined
							? buildClaudeSseFrames({
									model,
									blocks: [{ type: "text", text: "Done." }],
									stopReason: "end_turn",
									counter: captured.length
								})
							: buildClaudeSseFrames({
									model,
									blocks: [
										{
											type: "tool_use",
											id: `toolu_${String(stepIndex).padStart(2, "0")}`,
											name: step.name,
											input: step.input
										}
									],
									stopReason: "tool_use",
									counter: captured.length
								})
					writeSseResponse(res, frames)
					return
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ input_tokens: 10 }))
			})
			try {
				await runCli(
					"claude",
					[
						"-p",
						CLAUDE_PARITY_PROMPT,
						"--model",
						model,
						"--no-session-persistence",
						"--output-format",
						"json",
						"--setting-sources",
						"",
						"--settings",
						"{}",
						"--strict-mcp-config",
						"--mcp-config",
						'{"mcpServers":{}}',
						"--no-chrome",
						"--disable-slash-commands",
						"--exclude-dynamic-system-prompt-sections",
						"--dangerously-skip-permissions",
						"--tools",
						CLAUDE_PARITY_TOOLS
					],
					{
						cwd: workspaceDir,
						env: {
							PATH: process.env.PATH,
							HOME: configDir,
							TERM: "dumb",
							SHELL: "/bin/bash",
							LANG: "C.UTF-8",
							GIT_CONFIG_GLOBAL: "/dev/null",
							GIT_CONFIG_NOSYSTEM: "1",
							ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
							ANTHROPIC_API_KEY: "sk-ant-parity-dummy",
							CLAUDE_CONFIG_DIR: configDir,
							CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
							CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
							DISABLE_AUTOUPDATER: "1",
							DISABLE_TELEMETRY: "1"
						},
						timeoutMs: 60_000
					}
				)
			} finally {
				server.close()
			}
			return captured
		}
	)
}

/**
 * Captures deterministic multi-model, multi-round traffic from the pinned `claude` CLI.
 *
 * Points `claude` at an ephemeral `127.0.0.1` stub server with a dummy API key
 * inside isolated temporary git workspaces so fixtures can be refreshed and
 * verified identically on macOS and Linux CI without credentials.
 */
async function captureClaudeUpstreamRequests(): Promise<ClaudeParityFixture> {
	const models: Record<string, ClaudeModelCapture> = {}
	for (const entry of CLAUDE_PARITY_MODELS) {
		models[entry.model] = {
			steps: entry.steps,
			requests: await captureSingleModel(entry.model, entry.steps)
		}
	}
	return {
		harness: "claude",
		cliVersion: readCliVersion("claude"),
		prompt: CLAUDE_PARITY_PROMPT,
		tools: CLAUDE_PARITY_TOOLS,
		files: { ...CLAUDE_PARITY_FILES },
		script: CLAUDE_PARITY_SCRIPT.map(([name, input]) => [name, { ...input }]),
		models
	}
}

const OUT_PATH = resolve(import.meta.dirname, "../../packages/harness-claude/upstream/requests.json")
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
	const fixture = await captureClaudeUpstreamRequests()
	mkdirSync(dirname(OUT_PATH), { recursive: true })
	writeFileSync(OUT_PATH, `${JSON.stringify(fixture, undefined, "\t")}\n`, "utf8")
	const summary = Object.entries(fixture.models)
		.map(([model, data]) => `${model}:${data.requests.length}r`)
		.join(", ")
	console.log(`Captured claude (${fixture.cliVersion}) [${summary}] -> ${OUT_PATH}`)
}

export {
	buildClaudeSseFrames,
	captureClaudeUpstreamRequests,
	CLAUDE_PARITY_MODELS,
	CLAUDE_PARITY_PROMPT,
	countPriorToolUses,
	readDarwinBashNotices,
	resolveParityStep,
	seedParityGitWorkspace
}
export type { ClaudeParityFixture }
