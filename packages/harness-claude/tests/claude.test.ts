import { createClaudeHarnessAdapter } from "#/adapter.ts"
import { resolveClaudeCredential } from "#/client/auth.ts"
import { canonicalStringify, CLAUDE_IDENTITY, encodeSubscriptionWireBody } from "#/client/subscription-wire.ts"
import { xxh64 } from "#/client/xxh64.ts"
import { buildClaudeEnvironmentMessage } from "#/environment.ts"
import { buildClaudeSystemBlocks } from "#/prompts.ts"
import {
	consumeWorkingDirectoryUpdate,
	createClaudeToolSession,
	executeClaudeTool,
	getNativeClaudeTools
} from "#/tools/registry.ts"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import {
	type HarnessRunContext,
	type HarnessToolEnvironment,
	MODEL_DEFAULTS,
	ModelId,
	ResponseStreamEvent
} from "@cantos/core"
import { BackgroundTaskRegistry } from "@cantos/harness-runtime"

const PKG_ROOT = dirname(import.meta.dirname)

function runShellCommand(
	command: string,
	opts: { cwd: string; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	return new Promise((resolve) => {
		execFile("/bin/bash", ["-c", command], { cwd: opts.cwd, timeout: opts.timeoutMs }, (error, stdout, stderr) => {
			if (error === null) {
				resolve({ stdout, stderr, exitCode: 0 })
				return
			}
			const parsed = ExecErrorSchema.safeParse(error)
			resolve({ stdout, stderr, exitCode: parsed.success ? (parsed.data.code ?? 1) : 1 })
		})
	})
}

const CapturedMessageSchema = z.object({
	role: z.string(),
	content: z.array(z.record(z.string(), z.unknown()))
})

const CapturedBodySchema = z.object({
	messages: z.array(CapturedMessageSchema)
})

const ExecErrorSchema = z.object({
	stdout: z.string().optional(),
	stderr: z.string().optional(),
	code: z.number().optional()
})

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
	version: z.string(),
	artifacts: z.array(z.object({ path: z.string(), sha256: z.string() }))
})

describe("Claude upstream artifact integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json and model-aware bash-first prompts/tools", () => {
		const manifest = UpstreamManifest.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		expect(manifest.version).toBe("2.1.346")
		expect(manifest.artifacts.map((entry) => entry.path)).toEqual([
			"prompts/claude-code-system.json",
			"prompts/model-systems.json",
			"prompts/bash-first.json",
			"tools/upstream.json"
		])
		for (const artifact of manifest.artifacts) {
			const bytes = readFileSync(join(PKG_ROOT, artifact.path))
			const digest = createHash("sha256").update(bytes).digest("hex")
			expect(digest).toBe(artifact.sha256)
		}

		expect(MODEL_DEFAULTS.claude).toContain("claude-fable-5-2")
		expect(ModelId.parse("claude-fable-5-2")).toBe("claude-fable-5-2")

		const opusDarwinTools = getNativeClaudeTools("claude-opus-5-5", "darwin")
		const opusLinuxTools = getNativeClaudeTools("claude-opus-5-5", "linux")
		const fableLinuxTools = getNativeClaudeTools("claude-fable-5-2", "linux")
		const sonnetLinuxTools = getNativeClaudeTools("claude-sonnet-5-5", "linux")
		expect(opusDarwinTools.map((tool) => tool.name)).toEqual(["Bash", "Edit", "Read", "Write"])
		expect(opusDarwinTools[0]?.description).not.toContain("Avoid using this tool to run `cat`")
		expect(opusDarwinTools[0]?.description).toContain("This tool runs macOS's /bin/bash (version 3.2)")
		expect(opusDarwinTools[0]?.description).toContain("~/Library/Containers")
		expect(opusLinuxTools[0]?.description).not.toContain("Avoid using this tool to run `cat`")
		expect(opusLinuxTools[0]?.description).not.toContain("This tool runs macOS's /bin/bash (version 3.2)")
		expect(opusLinuxTools[0]?.description).not.toContain("~/Library/Containers")
		expect(fableLinuxTools[0]?.description).toContain("Avoid using this tool to run `cat`")
		expect(sonnetLinuxTools[0]?.description).toContain("Avoid using this tool to run `cat`")

		const opusSystem = buildClaudeSystemBlocks("claude-opus-5-5")
		const fableSystem = buildClaudeSystemBlocks("claude-fable-5-2")
		const sonnetSystem = buildClaudeSystemBlocks("claude-sonnet-5-5")
		const haikuSystem = buildClaudeSystemBlocks("claude-haiku-5-5")
		expect(opusSystem).toHaveLength(2)
		expect(fableSystem).toHaveLength(2)
		expect(sonnetSystem).toHaveLength(2)
		expect(haikuSystem).toHaveLength(2)
		expect(opusSystem[1]?.text).toContain("Do build original games,")
		expect(sonnetSystem[1]?.text).not.toContain("Do build original games,")
		expect(fableSystem[1]?.text).toContain("This iteration of Claude is Claude Fable 5.2")
		expect(fableSystem[1]?.text).toContain("# Finishing work")
		expect(haikuSystem[1]?.text).toContain("<total_tokens>15000000 tokens left</total_tokens>")

		const fableEnv = buildClaudeEnvironmentMessage({
			workspaceDir: "/workspace",
			isGitRepo: true,
			model: "claude-fable-5-2"
		})
		expect(fableEnv).toContain(
			"You are powered by the model named Fable 5.2. The exact model ID is claude-fable-5-2. Assistant knowledge cutoff is June 2026."
		)
		expect(fableEnv).not.toContain("While bypass permissions mode is active:")
		const haikuEnv = buildClaudeEnvironmentMessage({
			workspaceDir: "/workspace",
			isGitRepo: true,
			model: "claude-haiku-5-5"
		})
		expect(haikuEnv).toContain("<total_tokens>15000000 tokens left</total_tokens>")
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
		expect(body).toContain("x-anthropic-billing-header: cc_version=2.1.346.")
		expect(body).toMatch(/cch=[0-9a-f]{5};/u)
		expect(body).toContain(CLAUDE_IDENTITY)
	})
})

describe("Claude native tools (file-state & persistent Bash cwd)", () => {
	it("tracks Read/Edit/Write file state and persists/resets Bash working directory", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "cantos-claude-tools-")))
		try {
			mkdirSync(join(root, "sub"), { recursive: true })
			writeFileSync(join(root, "a.txt"), "hello\n", "utf8")
			writeFileSync(join(root, "c.txt"), "x\n", "utf8")

			const env: HarnessToolEnvironment = {
				rootDir: root,
				exec: (command, opts) =>
					runShellCommand(command, { cwd: opts?.cwd ?? root, timeoutMs: opts?.timeoutMs }),
				readFile: (path) => Promise.resolve(readFileSync(path, "utf8")),
				writeFile: (path, content) => {
					writeFileSync(path, content, "utf8")
					return Promise.resolve()
				},
				listFiles: () => Promise.resolve([])
			}
			const deps = { env, tasks: new BackgroundTaskRegistry(), session: createClaudeToolSession(root) }

			const readRes = await executeClaudeTool({ name: "Read", input: { file_path: join(root, "a.txt") } }, deps)
			expect(readRes).toEqual({ output: "1\thello\n2\t", isError: false })

			const editReadRes = await executeClaudeTool(
				{ name: "Edit", input: { file_path: join(root, "a.txt"), old_string: "hello", new_string: "bye" } },
				deps
			)
			expect(editReadRes.output).toBe(
				`The file ${join(root, "a.txt")} has been updated successfully. (file state is current in your context — no need to Read it back)`
			)

			const editUnreadRes = await executeClaudeTool(
				{ name: "Edit", input: { file_path: join(root, "c.txt"), old_string: "x", new_string: "y" } },
				deps
			)
			expect(editUnreadRes.output).toBe(`The file ${join(root, "c.txt")} has been updated successfully.`)

			const editErrRes = await executeClaudeTool(
				{ name: "Edit", input: { file_path: join(root, "c.txt"), old_string: "missing", new_string: "z" } },
				deps
			)
			expect(editErrRes).toEqual({
				output: "<tool_use_error>String to replace not found in file.\nString: missing</tool_use_error>",
				isError: true
			})

			const writeCreate = await executeClaudeTool(
				{ name: "Write", input: { file_path: join(root, "b.txt"), content: "new\n" } },
				deps
			)
			expect(writeCreate.output).toBe(
				`File created successfully at: ${join(root, "b.txt")} (file state is current in your context — no need to Read it back)`
			)

			const writeOverwrite = await executeClaudeTool(
				{ name: "Write", input: { file_path: join(root, "b.txt"), content: "updated\n" } },
				deps
			)
			expect(writeOverwrite.output).toBe(
				`The file ${join(root, "b.txt")} has been updated successfully. (file state is current in your context — no need to Read it back)`
			)

			const noOut = await executeClaudeTool({ name: "Bash", input: { command: "true" } }, deps)
			expect(noOut).toEqual({ output: "(Bash completed with no output)", isError: false })

			const enterSub = await executeClaudeTool({ name: "Bash", input: { command: "cd sub && pwd" } }, deps)
			expect(enterSub).toEqual({ output: join(root, "sub"), isError: false })
			expect(consumeWorkingDirectoryUpdate(deps.session)).toEqual({ prev: root, next: join(root, "sub") })

			const staySub = await executeClaudeTool({ name: "Bash", input: { command: "pwd" } }, deps)
			expect(staySub).toEqual({ output: join(root, "sub"), isError: false })
			expect(consumeWorkingDirectoryUpdate(deps.session)).toBeUndefined()

			const escapeRoot = await executeClaudeTool({ name: "Bash", input: { command: "cd /tmp && pwd" } }, deps)
			expect(escapeRoot).toEqual({ output: `/tmp\nShell cwd was reset to ${root}`, isError: false })
			expect(consumeWorkingDirectoryUpdate(deps.session)).toEqual({ prev: join(root, "sub"), next: root })

			const failCmd = await executeClaudeTool({ name: "Bash", input: { command: "exit 3" } }, deps)
			expect(failCmd).toEqual({ output: "Exit code 3", isError: true })
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

describe("createClaudeHarnessAdapter", () => {
	it("runs multi-round native tools over unified Responses-API history (including Codex items) with dynamic caching", async () => {
		const files = new Map<string, string>([["/workspace/hello.txt", "hello world\n"]])
		const virtualEnv: HarnessToolEnvironment = {
			rootDir: "/workspace",
			exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 1 }),
			readFile: (path) => {
				const value = files.get(path)
				return value === undefined ? Promise.reject(new Error(`ENOENT: ${path}`)) : Promise.resolve(value)
			},
			writeFile: (path, content) => {
				files.set(path, content)
				return Promise.resolve()
			},
			listFiles: () => Promise.resolve([...files.keys()])
		}

		const bodies: z.infer<typeof CapturedBodySchema>[] = []
		let callCount = 0
		const mockFetch: typeof fetch = (_input, init) => {
			callCount += 1
			if (typeof init?.body === "string") {
				bodies.push(CapturedBodySchema.parse(JSON.parse(init.body)))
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
		const round2Msgs = bodies[1]?.messages ?? []
		expect(round2Msgs[1]?.role).toBe("system")
		expect(round2Msgs.at(-2)?.content[0]).toMatchObject({
			type: "tool_use",
			name: "Edit",
			input: { replace_all: false }
		})
		const toolResultBlock = round2Msgs.at(-1)?.content[0]
		expect(toolResultBlock).toMatchObject({
			type: "tool_result",
			cache_control: { type: "ephemeral" }
		})
		expect(toolResultBlock?.is_error).toBeUndefined()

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
