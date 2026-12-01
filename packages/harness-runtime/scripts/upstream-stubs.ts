import type { ServerResponse } from "node:http"
import { join } from "node:path"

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

function claudeFrame(event: string, data: Record<string, unknown>): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function writeClaudeRoundOne(res: ServerResponse, model: string, workspaceDir: string): void {
	const editInput = JSON.stringify({
		file_path: join(workspaceDir, "hello.txt"),
		old_string: "world",
		new_string: "cantos"
	})
	writeSse(res, [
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
	writeSse(res, [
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

function codexFrame(data: Record<string, unknown>): string {
	return `data: ${JSON.stringify(data)}\n\n`
}

function writeCodexRoundOne(res: ServerResponse): void {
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
			codexFrame({ type: "response.created", response: { id: "resp_conformance_1", status: "in_progress" } }),
			codexFrame({ type: "response.output_item.added", output_index: 0, item: callItem }),
			codexFrame({ type: "response.output_item.done", output_index: 0, item: callItem }),
			codexFrame({
				type: "response.completed",
				response: {
					id: "resp_conformance_1",
					status: "completed",
					output: [callItem],
					usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 }
				}
			})
		],
		{ "x-codex-turn-state": "ts_conformance_1" }
	)
}

function writeCodexRoundTwo(res: ServerResponse): void {
	const msgItem = {
		id: "msg_conformance_2",
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "Patched app.ts." }]
	}
	writeSse(res, [
		codexFrame({ type: "response.created", response: { id: "resp_conformance_2", status: "in_progress" } }),
		codexFrame({ type: "response.output_item.added", output_index: 0, item: msgItem }),
		codexFrame({
			type: "response.output_text.delta",
			item_id: "msg_conformance_2",
			output_index: 0,
			content_index: 0,
			delta: "Patched app.ts."
		}),
		codexFrame({ type: "response.output_item.done", output_index: 0, item: msgItem }),
		codexFrame({
			type: "response.completed",
			response: {
				id: "resp_conformance_2",
				status: "completed",
				output: [msgItem],
				usage: { input_tokens: 110, output_tokens: 8, total_tokens: 118 }
			}
		})
	])
}

const CLAUDE_MODEL = "claude-opus-5-5"
const CLAUDE_PROMPT = "Change world to cantos in hello.txt"
const CODEX_MODEL = "gpt-6.2-sol"
const CODEX_PROMPT = "Change x to 2 in app.ts"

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

function buildCodexCaptureFlags(port: number): string[] {
	return [
		"exec",
		"--skip-git-repo-check",
		"--dangerously-bypass-approvals-and-sandbox",
		"-m",
		CODEX_MODEL,
		"-c",
		`openai_base_url="http://127.0.0.1:${port}/v1"`,
		"-c",
		"features.responses_websockets=false",
		"-c",
		"features.responses_websockets_v2=false",
		CODEX_PROMPT
	]
}

export {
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
}
