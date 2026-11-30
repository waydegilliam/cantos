import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"

import {
	pairTools,
	TurnStreamEventSchema,
	type TurnExecutionContext,
	type TurnStreamEvent,
	type VirtualToolEnvironment
} from "@cantos/core"

import {
	canonicalStringify,
	CLAUDE_IDENTITY,
	createClaudeHarnessAdapter,
	encodeSubscriptionWireBody,
	getNativeClaudeTools,
	xxh64
} from "#/index.ts"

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

describe("Claude upstream artifact integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json", () => {
		const manifest = JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8")) as {
			artifacts: { path: string; sha256: string }[]
		}
		for (const artifact of manifest.artifacts) {
			const localPath = artifact.path === "tools/src/tools/upstream.json" ? "tools/upstream.json" : artifact.path
			const bytes = readFileSync(join(PKG_ROOT, localPath))
			const digest = createHash("sha256").update(bytes).digest("hex")
			expect(digest).toBe(artifact.sha256)
		}
		const tools = getNativeClaudeTools()
		expect(tools.map((tool) => tool.name)).toEqual(["Bash", "Edit", "Read", "Write"])
	})
})

describe("Claude subscription wire & xxh64", () => {
	it("matches reference XXH64 test vectors", () => {
		expect(xxh64(new Uint8Array(), 0n)).toBe(0xef_46_db_37_51_d8_e9_99n)
		expect(xxh64(Buffer.from("hello", "utf8"), 0n)).toBe(0x26_c7_82_7d_88_9f_6d_a3n)
	})

	it("encodes billing header, fingerprint, cch checksum, and canonical key order", () => {
		const body = encodeSubscriptionWireBody(
			{
				model: "claude-opus-5-5",
				max_tokens: 1024,
				system: [{ text: "Custom system", type: "text" }]
			},
			[{ role: "user", content: [{ type: "text", text: "Hello from Cantos harness test" }] }],
			{ accountUuid: "acct-1", installId: "inst-1", version: "2.1.325" },
			"sess-123"
		)

		expect(canonicalStringify({ beta: 1, text: "hi", type: "text", alpha: 2 })).toBe(
			'{"type":"text","text":"hi","beta":1,"alpha":2}'
		)
		expect(body).toContain("x-anthropic-billing-header: cc_version=2.1.325.")
		expect(body).toMatch(/cch=[0-9a-f]{5};/u)
		expect(body).not.toContain("cch=00000")
		expect(body).toContain(CLAUDE_IDENTITY)
		const parsed = JSON.parse(body) as { metadata: { user_id: string }; stream: boolean }
		expect(parsed.stream).toBe(true)
		const userId = JSON.parse(parsed.metadata.user_id) as { session_id: string; account_uuid: string }
		expect(userId.session_id).toBe("sess-123")
		expect(userId.account_uuid).toBe("acct-1")
	})
})

describe("createClaudeHarnessAdapter", () => {
	it("runs a multi-round native tool loop and emits valid TurnStreamEvents", async () => {
		const files = new Map<string, string>([["/workspace/hello.txt", "hello world\n"]])
		const virtualEnv: VirtualToolEnvironment = {
			rootDir: "/workspace",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => {
				const value = files.get(path)
				if (value === undefined) {
					return Promise.reject(new Error(`ENOENT: ${path}`))
				}
				return Promise.resolve(value)
			},
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		let callCount = 0
		const capturedRequests: Record<string, unknown>[] = []
		const mockFetch: typeof fetch = (_url, init) => {
			callCount += 1
			if (typeof init?.body === "string") {
				capturedRequests.push(JSON.parse(init.body) as Record<string, unknown>)
			}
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

		const adapter = createClaudeHarnessAdapter({
			auth: { mode: "api-key", apiKey: "test-key" },
			fetchImpl: mockFetch
		})

		const ctx: TurnExecutionContext = {
			runId: "run_1",
			turnId: "turn_1",
			threadId: "thread_1",
			spaceId: "space_1",
			harnessId: "claude",
			executionTier: "virtual",
			request: {
				kind: "request",
				id: "req_1",
				seq: 1,
				deliveryMode: "follow_up",
				source: { kind: "user" },
				parts: [{ partKind: "user-prompt", text: "Change world to cantos in hello.txt" }]
			},
			virtualEnv,
			abortSignal: new AbortController().signal
		}

		const events: TurnStreamEvent[] = []
		for await (const event of adapter.streamTurn(ctx)) {
			expect(TurnStreamEventSchema.safeParse(event).success).toBe(true)
			events.push(event)
		}

		expect(callCount).toBe(2)
		expect(files.get("/workspace/hello.txt")).toBe("hello cantos\n")
		expect(capturedRequests).toHaveLength(2)

		const endedParts = events
			.filter((ev): ev is Extract<TurnStreamEvent, { eventKind: "part_end" }> => ev.eventKind === "part_end")
			.map((ev) => ev.part)
		const paired = pairTools(endedParts)
		expect(paired).toHaveLength(2)
		expect(paired[0]?.entryKind).toBe("tool")
		expect(paired[1]).toMatchObject({ entryKind: "text", content: "Updated hello.txt." })

		const finished = events.find(
			(ev): ev is Extract<TurnStreamEvent, { eventKind: "turn_finished" }> => ev.eventKind === "turn_finished"
		)
		expect(finished?.state).toBe("complete")
		expect(finished?.usage).toMatchObject({ inputTokens: 240, outputTokens: 35, cacheReadTokens: 20 })
	})
})
