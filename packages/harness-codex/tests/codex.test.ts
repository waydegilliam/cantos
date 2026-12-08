import { createCodexHarnessAdapter } from "#/adapter.ts"
import { resolveCodexCredential } from "#/client/auth.ts"
import { TURN_STATE_HEADER } from "#/client/responses-stream.ts"
import { historyToCodexInput } from "#/history.ts"
import { executeApplyPatch } from "#/tools/apply-patch.ts"
import { getNativeCodexTools } from "#/tools/registry.ts"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { type HarnessRunContext, type HarnessToolEnvironment, ResponseStreamEvent } from "@cantos/core"

const PKG_ROOT = dirname(import.meta.dirname)

function sseResponse(events: readonly unknown[], headers: Record<string, string> = {}): Response {
	const encoder = new TextEncoder()
	const payload = events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(payload))
			controller.close()
		}
	})
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", ...headers } })
}

const UpstreamManifest = z.object({
	prompts: z.array(z.object({ file: z.string(), sha256: z.string() })),
	unknown_model_prompt: z.object({ file: z.string(), sha256: z.string() })
})

describe("Codex upstream prompt integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json", () => {
		const manifest = UpstreamManifest.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		for (const entry of [...manifest.prompts, manifest.unknown_model_prompt]) {
			const bytes = readFileSync(join(PKG_ROOT, "prompts", entry.file))
			const digest = createHash("sha256").update(bytes).digest("hex")
			expect(digest).toBe(entry.sha256)
		}
		expect(getNativeCodexTools().find((tool) => tool.name === "apply_patch")?.type).toBe("custom")
	})
})

describe("Codex environment context & apply_patch", () => {
	it("prepends <environment_context> with cwd when converting history", () => {
		const [first] = historyToCodexInput([], "/repo")
		expect(first?.type).toBe("message")
		if (first?.type === "message") {
			expect(first.role).toBe("user")
			expect(first.content[0]?.text).toContain("<cwd>/repo</cwd>")
		}
	})

	it("applies Add File and Update File hunks through HarnessToolEnvironment", async () => {
		const files = new Map<string, string>([["/repo/a.txt", "line1\nline2\nline3\n"]])
		const env: HarnessToolEnvironment = {
			rootDir: "/repo",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => Promise.resolve(files.get(path) ?? ""),
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}
		const patch = [
			"*** Begin Patch",
			"*** Update File: a.txt",
			"@@",
			" line1",
			"-line2",
			"+line2-updated",
			" line3",
			"*** Add File: b.txt",
			"+new file",
			"*** End Patch"
		].join("\n")
		const out = await executeApplyPatch(patch, env)
		expect(out).toContain("M a.txt")
		expect(files.get("/repo/a.txt")).toBe("line1\nline2-updated\nline3\n")
		expect(files.get("/repo/b.txt")).toBe("new file\n")
	})
})

describe("createCodexHarnessAdapter", () => {
	it("runs multi-round Responses SSE with apply_patch over unified history (including Claude items)", async () => {
		const files = new Map<string, string>([["/repo/app.ts", "export const x = 1\n"]])
		const virtualEnv: HarnessToolEnvironment = {
			rootDir: "/repo",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => Promise.resolve(files.get(path) ?? ""),
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		let calls = 0
		const seenTurnStates: (string | undefined)[] = []
		const mockFetch: typeof fetch = (_url, init) => {
			calls += 1
			const headers = new Headers(init?.headers)
			seenTurnStates.push(headers.get(TURN_STATE_HEADER) ?? undefined)
			if (calls === 1) {
				const patch = [
					"*** Begin Patch",
					"*** Update File: app.ts",
					"@@",
					"-export const x = 1",
					"+export const x = 2",
					"*** End Patch"
				].join("\n")
				return Promise.resolve(
					sseResponse(
						[
							{ type: "response.created", response: { id: "resp_1" } },
							{
								type: "response.output_item.done",
								item: {
									type: "custom_tool_call",
									call_id: "call_p1",
									name: "apply_patch",
									input: patch
								}
							},
							{
								type: "response.completed",
								response: { id: "resp_1", usage: { input_tokens: 80, output_tokens: 20 } }
							}
						],
						{ [TURN_STATE_HEADER]: "ts_round_1" }
					)
				)
			}
			return Promise.resolve(
				sseResponse([
					{ type: "response.created", response: { id: "resp_2" } },
					{ type: "response.output_text.delta", delta: "Patched app.ts." },
					{
						type: "response.completed",
						response: {
							id: "resp_2",
							usage: { input_tokens: 110, output_tokens: 8, input_tokens_details: { cached_tokens: 60 } }
						}
					}
				])
			)
		}

		const adapter = createCodexHarnessAdapter({ fetchImpl: mockFetch })
		const now = Date.now()
		const ctx: HarnessRunContext = {
			responseId: "resp_codex_1",
			conversationId: "conv_1",
			accountId: "acct_codex_1",
			credential: { type: "api_key", apiKey: "sk-test" },
			history: [
				{
					id: "i0",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Hi" }],
					created_at: now
				},
				{
					id: "i1",
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Hello from Claude!" }],
					provider: {
						type: "claude",
						model: "claude-opus-5-5",
						account_id: "acct_claude_1"
					},
					created_at: now
				},
				{
					id: "i2",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Change x to 2 in app.ts" }],
					created_at: now
				}
			],
			virtualEnv,
			abortSignal: new AbortController().signal
		}

		const events: ResponseStreamEvent[] = []
		for await (const event of adapter.streamResponse(ctx)) {
			expect(ResponseStreamEvent.safeParse(event).success).toBe(true)
			events.push(event)
		}

		expect(calls).toBe(2)
		expect(seenTurnStates).toEqual([undefined, "ts_round_1"])
		expect(files.get("/repo/app.ts")).toBe("export const x = 2\n")
		const completed = events.find(
			(ev): ev is Extract<ResponseStreamEvent, { type: "response.completed" }> => ev.type === "response.completed"
		)
		expect(completed?.status).toBe("completed")
		expect(completed?.usage).toMatchObject({ input_tokens: 190, output_tokens: 28, cached_tokens: 60 })
	})

	it("uses hardened OAuth token refresh (redirect: error and secret redaction)", async () => {
		const captured: { init?: RequestInit } = {}
		const mockRefreshFail: typeof fetch = (_input, init) => {
			captured.init = init
			return Promise.resolve(new Response("bad refresh_token=rt-codex-secret", { status: 400 }))
		}
		await expect(
			resolveCodexCredential(
				{
					type: "oauth",
					accessToken: "expired",
					refreshToken: "rt-codex-secret",
					expiresAt: Date.now() - 1000
				},
				mockRefreshFail
			)
		).rejects.toThrow("ChatGPT OAuth token request failed (400): bad refresh_token=[REDACTED]")
		expect(captured.init?.redirect).toBe("error")
	})
})
