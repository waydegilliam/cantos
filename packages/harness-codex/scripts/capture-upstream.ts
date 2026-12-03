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

const CODEX_MODEL = "gpt-6.2-sol"
const CODEX_PROMPT = "Change x to 2 in app.ts"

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
	writeSseResponse(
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
	writeSseResponse(res, [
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

/**
 * Captures a deterministic 2-round `apply_patch` tool turn from the pinned `codex` CLI.
 *
 * Points `codex` at an ephemeral `127.0.0.1` stub server with a dummy API key
 * so conformance fixtures can be refreshed or verified offline without credentials.
 */
function captureCodexUpstreamRequests(): Promise<GoldenRequestsFixture> {
	return runWithCaptureDirs(
		{ ws: "cantos-codex-ws-", cfg: "cantos-codex-home-" },
		async ({ workspaceDir, configDir }) => {
			writeFileSync(join(workspaceDir, "app.ts"), "export const x = 1\n", "utf8")
			const captured: CapturedHttpRequest[] = []
			const { server, port } = await listenLocal(async (req, res) => {
				const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
				if (req.method === "POST" && (pathname === "/v1/responses" || pathname === "/responses")) {
					captured.push(
						await recordCapturedRequest(req, captured.length + 1, { cwd: workspaceDir, configDir })
					)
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

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const outPath = resolve(import.meta.dirname, "../upstream/golden-requests.json")
	const fixture = await captureCodexUpstreamRequests()
	writeGoldenFixture(outPath, fixture)
	console.log(`Captured ${fixture.requests.length} codex rounds (${fixture.cliVersion}) -> ${outPath}`)
}

export { captureCodexUpstreamRequests, CODEX_MODEL, CODEX_PROMPT }
