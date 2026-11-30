import { describe, expect, it } from "vitest"

import {
	pairTools,
	TurnStreamEventSchema,
	type TurnExecutionContext,
	type TurnStreamEvent,
	type VirtualToolEnvironment
} from "@cantos/core"
import { BackgroundTaskRegistry } from "@cantos/harness-runtime"

import {
	createAntigravityHarnessAdapter,
	createAntigravityPrefix,
	EFFICIENCY_REMINDER,
	encodeGeminiRequest,
	executeAntigravityTool,
	loadAntigravityToolDeclarations,
	profileForModel,
	SKIP_SIGNATURE
} from "#/index.ts"

function geminiSseResponse(chunks: readonly unknown[]): Response {
	const encoder = new TextEncoder()
	const payload = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(payload))
			controller.close()
		}
	})
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

describe("Antigravity wire encoding & declarations", () => {
	it("loads agy tool declarations and swaps read_file for Claude models", () => {
		const geminiDecls = loadAntigravityToolDeclarations(false)
		expect(geminiDecls.map((decl) => decl.name)).toContain("read_file")
		expect(geminiDecls.map((decl) => decl.name)).toContain("run_command")

		const claudeDecls = loadAntigravityToolDeclarations(true)
		const geminiRead = geminiDecls.find((decl) => decl.name === "read_file")
		const claudeRead = claudeDecls.find((decl) => decl.name === "read_file")
		expect(claudeRead).toBeDefined()
		expect(JSON.stringify(claudeRead)).not.toBe(JSON.stringify(geminiRead))
	})

	it("sorts functionCall args, injects SKIP_SIGNATURE, and toggles labels by route", () => {
		const profile = profileForModel("gemini-4-neon", "medium")
		const prefix = createAntigravityPrefix("system prompt", loadAntigravityToolDeclarations(false))
		const encoded = encodeGeminiRequest({
			contents: [
				{
					role: "model",
					parts: [{ functionCall: { name: "read_file", args: { StartLine: 1, Path: "/a.ts" } } }]
				}
			],
			prefix,
			profile,
			ids: { cascade: "c1", trajectory: "t1" },
			step: 1,
			call: 1,
			includeLabels: true
		})

		expect(encoded).toContain(`"args":{"Path":"/a.ts","StartLine":1}`)
		expect(encoded).toContain(`"thoughtSignature":"${SKIP_SIGNATURE}"`)
		expect(encoded).toContain(`"client":"antigravity-cli"`)

		const withoutLabels = encodeGeminiRequest({
			contents: [],
			prefix,
			profile,
			ids: { cascade: "c1", trajectory: "t1" },
			step: 1,
			call: 1,
			includeLabels: false
		})
		expect(withoutLabels).not.toContain(`"labels"`)
	})

	it("truncates tool outputs larger than 10,240 bytes and saves full output to step file", async () => {
		const files = new Map<string, string>([["/ws/big.txt", "x".repeat(15_000)]])
		const env: VirtualToolEnvironment = {
			rootDir: "/ws",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => Promise.resolve(files.get(path) ?? ""),
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		const result = await executeAntigravityTool(
			"read_file",
			{ Path: "/ws/big.txt" },
			{ env, tasks: new BackgroundTaskRegistry(), step: 7, brainDir: "/app/brain/s1" }
		)
		expect(result.isError).toBe(false)
		expect(result.body).toContain("The tool's output was truncated due to being too long.")
		expect(files.has("/app/brain/s1/.system_generated/steps/7/output.txt")).toBe(true)
	})
})

describe("createAntigravityHarnessAdapter", () => {
	it("runs multi-round engine tools, emits efficiency reminder, and keeps prefix cache-stable", async () => {
		const files = new Map<string, string>([["/ws/notes.txt", "alpha\nbeta\n"]])
		const virtualEnv: VirtualToolEnvironment = {
			rootDir: "/ws",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
			readFile: (path) => Promise.resolve(files.get(path) ?? ""),
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		let calls = 0
		const capturedBodies: string[] = []
		const mockFetch: typeof fetch = (_url, init) => {
			calls += 1
			if (typeof init?.body === "string") {
				capturedBodies.push(init.body)
			}
			if (calls === 1) {
				return Promise.resolve(
					geminiSseResponse([
						{
							candidates: [
								{
									content: {
										role: "model",
										parts: [
											{ text: "Checking notes.txt", thought: true, thoughtSignature: "sig_1" },
											{
												functionCall: {
													id: "fc_1",
													name: "read_file",
													args: { Path: "/ws/notes.txt" }
												}
											}
										]
									}
								}
							],
							usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15, thoughtsTokenCount: 5 }
						}
					])
				)
			}
			if (calls === 2) {
				return Promise.resolve(
					geminiSseResponse([
						{
							candidates: [
								{
									content: {
										role: "model",
										parts: [
											{
												functionCall: {
													id: "fc_2",
													name: "edit_file",
													args: {
														Path: "/ws/notes.txt",
														Target: "beta",
														Replacement: "gamma"
													}
												}
											}
										]
									}
								}
							],
							usageMetadata: {
								promptTokenCount: 260,
								cachedContentTokenCount: 180,
								candidatesTokenCount: 18
							}
						}
					])
				)
			}
			return Promise.resolve(
				geminiSseResponse([
					{
						candidates: [
							{
								content: { role: "model", parts: [{ text: "Replaced beta with gamma." }] },
								finishReason: "STOP"
							}
						],
						usageMetadata: { promptTokenCount: 310, cachedContentTokenCount: 240, candidatesTokenCount: 9 }
					}
				])
			)
		}

		const adapter = createAntigravityHarnessAdapter({
			auth: { method: "api-key", apiKey: "test-gemini-key" },
			fetchImpl: mockFetch
		})

		const ctx: TurnExecutionContext = {
			runId: "run_agy_1",
			turnId: "turn_agy_1",
			threadId: "thread_agy_1",
			spaceId: "space_1",
			harnessId: "antigravity",
			executionTier: "virtual",
			request: {
				kind: "request",
				id: "req_1",
				seq: 1,
				deliveryMode: "follow_up",
				source: { kind: "user" },
				parts: [{ partKind: "user-prompt", text: "Replace beta with gamma in notes.txt" }]
			},
			virtualEnv,
			abortSignal: new AbortController().signal
		}

		const events: TurnStreamEvent[] = []
		for await (const event of adapter.streamTurn(ctx)) {
			expect(TurnStreamEventSchema.safeParse(event).success).toBe(true)
			events.push(event)
		}

		expect(calls).toBe(3)
		expect(files.get("/ws/notes.txt")).toBe("alpha\ngamma\n")

		// Third request should include the efficiency reminder after 2 consecutive single-call rounds.
		expect(capturedBodies[2]).toContain(JSON.stringify(EFFICIENCY_REMINDER).slice(1, -1))

		// System instruction and tools prefix must stay byte-identical across all 3 requests.
		const parsed0 = JSON.parse(capturedBodies[0] ?? "{}") as Record<string, unknown>
		const parsed2 = JSON.parse(capturedBodies[2] ?? "{}") as Record<string, unknown>
		expect(JSON.stringify(parsed0.systemInstruction)).toBe(JSON.stringify(parsed2.systemInstruction))
		expect(JSON.stringify(parsed0.tools)).toBe(JSON.stringify(parsed2.tools))

		const endedParts = events
			.filter((ev): ev is Extract<TurnStreamEvent, { eventKind: "part_end" }> => ev.eventKind === "part_end")
			.map((ev) => ev.part)
		const paired = pairTools(endedParts)
		expect(paired.some((entry) => entry.entryKind === "thinking")).toBe(true)
		expect(paired.filter((entry) => entry.entryKind === "tool")).toHaveLength(2)
		expect(paired.at(-1)).toMatchObject({ entryKind: "text", content: "Replaced beta with gamma." })
	})
})
