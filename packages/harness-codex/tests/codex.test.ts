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
	computeCodexContextDelta,
	createCodexHarnessAdapter,
	executeApplyPatch,
	getNativeCodexTools,
	TURN_STATE_HEADER
} from "#/index.ts"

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
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "text/event-stream", ...headers }
	})
}

describe("Codex upstream prompt integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json", () => {
		const manifest = JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8")) as {
			prompts: { file: string; sha256: string }[]
			unknown_model_prompt: { file: string; sha256: string }
		}
		for (const entry of [...manifest.prompts, manifest.unknown_model_prompt]) {
			const bytes = readFileSync(join(PKG_ROOT, "prompts", entry.file))
			const digest = createHash("sha256").update(bytes).digest("hex")
			expect(digest).toBe(entry.sha256)
		}
		const tools = getNativeCodexTools()
		const patchTool = tools.find((tool) => tool.name === "apply_patch")
		expect(patchTool?.type).toBe("custom")
	})
})

describe("Codex context diffing & apply_patch", () => {
	it("emits full context first and minimal diff when cwd changes", () => {
		const first = {
			cwd: "/repo",
			shell: "/bin/zsh",
			currentDate: "2026-11-29",
			timezone: "UTC",
			agentsMd: "Be concise."
		}
		const full = computeCodexContextDelta(undefined, first)
		expect(full).toContain("# AGENTS.md instructions for /repo")
		expect(full).toContain("<cwd>/repo</cwd>")

		expect(computeCodexContextDelta(first, first)).toBeUndefined()

		const diff = computeCodexContextDelta(first, { ...first, cwd: "/repo/sub" })
		expect(diff).toContain("<cwd>/repo/sub</cwd>")
		expect(diff).not.toContain("AGENTS.md")
	})

	it("applies Add File and Update File hunks through VirtualToolEnvironment", async () => {
		const files = new Map<string, string>([["/repo/a.txt", "line1\nline2\nline3\n"]])
		const env: VirtualToolEnvironment = {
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
		expect(out).toContain("A b.txt")
		expect(files.get("/repo/a.txt")).toBe("line1\nline2-updated\nline3\n")
		expect(files.get("/repo/b.txt")).toBe("new file\n")
	})
})

describe("createCodexHarnessAdapter", () => {
	it("runs a multi-round Responses SSE loop with apply_patch and propagates turn state", async () => {
		const files = new Map<string, string>([["/repo/app.ts", "export const x = 1\n"]])
		const virtualEnv: VirtualToolEnvironment = {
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
			const headers = (init?.headers ?? {}) as Record<string, string>
			seenTurnStates.push(headers[TURN_STATE_HEADER])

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

		const adapter = createCodexHarnessAdapter({
			auth: { mode: "api-key", apiKey: "sk-test" },
			fetchImpl: mockFetch
		})

		const ctx: TurnExecutionContext = {
			runId: "run_codex_1",
			turnId: "turn_codex_1",
			threadId: "thread_codex_1",
			spaceId: "space_1",
			harnessId: "codex",
			executionTier: "virtual",
			request: {
				kind: "request",
				id: "req_1",
				seq: 1,
				deliveryMode: "follow_up",
				source: { kind: "user" },
				parts: [{ partKind: "user-prompt", text: "Change x to 2 in app.ts" }]
			},
			virtualEnv,
			abortSignal: new AbortController().signal
		}

		const events: TurnStreamEvent[] = []
		for await (const event of adapter.streamTurn(ctx)) {
			expect(TurnStreamEventSchema.safeParse(event).success).toBe(true)
			events.push(event)
		}

		expect(calls).toBe(2)
		expect(seenTurnStates).toEqual([undefined, "ts_round_1"])
		expect(files.get("/repo/app.ts")).toBe("export const x = 2\n")

		const endedParts = events
			.filter((ev): ev is Extract<TurnStreamEvent, { eventKind: "part_end" }> => ev.eventKind === "part_end")
			.map((ev) => ev.part)
		const paired = pairTools(endedParts)
		expect(paired).toHaveLength(2)
		expect(paired[0]?.entryKind).toBe("tool")
		expect(paired[1]).toMatchObject({ entryKind: "text", content: "Patched app.ts." })
	})
})
