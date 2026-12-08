import { createClaudeHarnessAdapter } from "#/adapter.ts"
import { resolveClaudeCredential } from "#/client/auth.ts"
import { canonicalStringify, CLAUDE_IDENTITY, encodeSubscriptionWireBody } from "#/client/subscription-wire.ts"
import { xxh64 } from "#/client/xxh64.ts"
import { getNativeClaudeTools } from "#/tools/registry.ts"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import { type HarnessRunContext, type HarnessToolEnvironment, ResponseStreamEvent } from "@cantos/core"

const PKG_ROOT = dirname(import.meta.dirname)

function sseResponse(events: readonly { event: string; data: unknown }[]): Response {
	const encoder = new TextEncoder()
	const payload = events.map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`).join("")
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(payload))
			controller.close()
		}
	})
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

const UpstreamManifest = z.object({
	artifacts: z.array(z.object({ path: z.string(), sha256: z.string() }))
})

describe("Claude upstream artifact integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json", () => {
		const manifest = UpstreamManifest.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		for (const artifact of manifest.artifacts) {
			const bytes = readFileSync(join(PKG_ROOT, artifact.path))
			const digest = createHash("sha256").update(bytes).digest("hex")
			expect(digest).toBe(artifact.sha256)
		}
		expect(getNativeClaudeTools().map((tool) => tool.name)).toEqual(["Bash", "Edit", "Read", "Write"])
	})
})

describe("Claude subscription wire & xxh64", () => {
	it("matches reference XXH64 test vectors and encodes billing header + cch", () => {
		expect(xxh64(new Uint8Array(), 0n)).toBe(0xef_46_db_37_51_d8_e9_99n)
		expect(xxh64(Buffer.from("hello", "utf8"), 0n)).toBe(0x26_c7_82_7d_88_9f_6d_a3n)

		const body = encodeSubscriptionWireBody(
			{ model: "claude-opus-5-5", max_tokens: 1024, system: [{ text: "Custom", type: "text" }] },
			[{ role: "user", content: [{ type: "text", text: "Hello from Cantos harness test" }] }],
			{ accountUuid: "acct-1", sessionId: "conv_123" }
		)
		expect(canonicalStringify({ beta: 1, text: "hi", type: "text", alpha: 2 })).toBe(
			'{"type":"text","text":"hi","beta":1,"alpha":2}'
		)
		expect(body).toContain("x-anthropic-billing-header: cc_version=2.1.325.")
		expect(body).toMatch(/cch=[0-9a-f]{5};/u)
		expect(body).toContain(CLAUDE_IDENTITY)
	})
})

describe("createClaudeHarnessAdapter", () => {
	it("runs multi-round native tools over unified Responses-API history (including Codex items)", async () => {
		const files = new Map<string, string>([["/workspace/hello.txt", "hello world\n"]])
		const virtualEnv: HarnessToolEnvironment = {
			rootDir: "/workspace",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => Promise.resolve(files.get(path) ?? ""),
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		let callCount = 0
		const mockFetch: typeof fetch = () => {
			callCount += 1
			if (callCount === 1) {
				return Promise.resolve(
					sseResponse([
						{
							event: "message_start",
							data: {
								type: "message_start",
								message: { usage: { input_tokens: 100, cache_read_input_tokens: 20 } }
							}
						},
						{
							event: "content_block_start",
							data: {
								type: "content_block_start",
								index: 0,
								content_block: { type: "tool_use", id: "toolu_1", name: "Edit" }
							}
						},
						{
							event: "content_block_delta",
							data: {
								type: "content_block_delta",
								index: 0,
								delta: {
									type: "input_json_delta",
									partial_json: JSON.stringify({
										file_path: "hello.txt",
										old_string: "world",
										new_string: "cantos"
									})
								}
							}
						},
						{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
						{
							event: "message_delta",
							data: {
								type: "message_delta",
								delta: { stop_reason: "tool_use" },
								usage: { output_tokens: 25 }
							}
						},
						{ event: "message_stop", data: { type: "message_stop" } }
					])
				)
			}
			return Promise.resolve(
				sseResponse([
					{
						event: "message_start",
						data: { type: "message_start", message: { usage: { input_tokens: 140 } } }
					},
					{
						event: "content_block_start",
						data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }
					},
					{
						event: "content_block_delta",
						data: {
							type: "content_block_delta",
							index: 0,
							delta: { type: "text_delta", text: "Updated hello.txt." }
						}
					},
					{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
					{
						event: "message_delta",
						data: {
							type: "message_delta",
							delta: { stop_reason: "end_turn" },
							usage: { output_tokens: 10 }
						}
					},
					{ event: "message_stop", data: { type: "message_stop" } }
				])
			)
		}

		const adapter = createClaudeHarnessAdapter({ fetchImpl: mockFetch })
		const now = Date.now()
		const ctx: HarnessRunContext = {
			responseId: "resp_1",
			conversationId: "conv_1",
			accountId: "acct_claude_1",
			credential: { type: "api_key", apiKey: "test-key" },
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
					content: [{ type: "output_text", text: "Hello from Codex!" }],
					provider: {
						type: "codex",
						model: "gpt-6.2-sol",
						account_id: "acct_codex_1"
					},
					created_at: now
				},
				{
					id: "i2",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Change world to cantos in hello.txt" }],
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

		expect(callCount).toBe(2)
		expect(files.get("/workspace/hello.txt")).toBe("hello cantos\n")
		const completed = events.find(
			(ev): ev is Extract<ResponseStreamEvent, { type: "response.completed" }> => ev.type === "response.completed"
		)
		expect(completed?.status).toBe("completed")
		expect(completed?.usage).toMatchObject({ input_tokens: 240, output_tokens: 35, cached_tokens: 20 })
	})

	it("uses hardened OAuth token refresh (redirect: error and secret redaction)", async () => {
		const captured: { init?: RequestInit } = {}
		const mockRefreshFail: typeof fetch = (_input, init) => {
			captured.init = init
			return Promise.resolve(new Response("bad refresh_token=rt-claude-secret", { status: 400 }))
		}
		await expect(
			resolveClaudeCredential(
				{
					type: "oauth",
					accessToken: "expired",
					refreshToken: "rt-claude-secret",
					expiresAt: Date.now() - 1000
				},
				mockRefreshFail
			)
		).rejects.toThrow("Claude OAuth token refresh failed (400): bad refresh_token=[REDACTED]")
		expect(captured.init?.redirect).toBe("error")
	})
})
