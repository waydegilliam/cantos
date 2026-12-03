import { writeFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { join, resolve } from "node:path"

import {
	type CapturedHttpRequest,
	type GoldenRequestsFixture,
	listenLocal,
	readCliVersion,
	recordCapturedRequest,
	runCli,
	runWithCaptureDirs,
	writeGoldenFixture,
	writeSseResponse
} from "@cantos/harness-runtime"

const CLAUDE_MODEL = "claude-opus-5-5"
const CLAUDE_PROMPT = "Change world to cantos in hello.txt"

const CLAUDE_CAPTURE_FLAGS = [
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

function claudeFrame(event: string, data: Record<string, unknown>): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function writeClaudeRoundOne(res: ServerResponse, model: string, workspaceDir: string): void {
	const editInput = JSON.stringify({
		file_path: join(workspaceDir, "hello.txt"),
		old_string: "world",
		new_string: "cantos"
	})
	writeSseResponse(res, [
		claudeFrame("message_start", {
			type: "message_start",
			message: {
				id: "msg_conformance_1",
				type: "message",
				role: "assistant",
				model,
				content: [],
				usage: { input_tokens: 100, output_tokens: 1 }
			}
		}),
		claudeFrame("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_conformance_1", name: "Edit", input: {} }
		}),
		claudeFrame("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: editInput }
		}),
		claudeFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
		claudeFrame("message_delta", {
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 25 }
		}),
		claudeFrame("message_stop", { type: "message_stop" })
	])
}

function writeClaudeRoundTwo(res: ServerResponse, model: string): void {
	writeSseResponse(res, [
		claudeFrame("message_start", {
			type: "message_start",
			message: {
				id: "msg_conformance_2",
				type: "message",
				role: "assistant",
				model,
				content: [],
				usage: { input_tokens: 140, output_tokens: 1 }
			}
		}),
		claudeFrame("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" }
		}),
		claudeFrame("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Updated hello.txt." }
		}),
		claudeFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
		claudeFrame("message_delta", {
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 10 }
		}),
		claudeFrame("message_stop", { type: "message_stop" })
	])
}

/**
 * Captures a deterministic 2-round `Edit` tool turn from the pinned `claude` CLI.
 *
 * Points `claude` at an ephemeral `127.0.0.1` stub server with a dummy API key
 * so conformance fixtures can be refreshed or verified offline without credentials.
 */
function captureClaudeUpstreamRequests(): Promise<GoldenRequestsFixture> {
	return runWithCaptureDirs(
		{ ws: "cantos-claude-ws-", cfg: "cantos-claude-cfg-" },
		async ({ workspaceDir, configDir }) => {
			writeFileSync(join(workspaceDir, "hello.txt"), "hello world\n", "utf8")
			const captured: CapturedHttpRequest[] = []
			const { server, port } = await listenLocal(async (req, res) => {
				if (req.method === "POST" && new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/v1/messages") {
					captured.push(
						await recordCapturedRequest(req, captured.length + 1, { cwd: workspaceDir, configDir })
					)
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const outPath = resolve(import.meta.dirname, "../upstream/golden-requests.json")
	const fixture = await captureClaudeUpstreamRequests()
	writeGoldenFixture(outPath, fixture)
	console.log(`Captured ${fixture.requests.length} claude rounds (${fixture.cliVersion}) -> ${outPath}`)
}

export { captureClaudeUpstreamRequests, CLAUDE_MODEL, CLAUDE_PROMPT }
