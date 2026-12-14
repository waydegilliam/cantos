import { createClaudeHarnessAdapter } from "#/adapter.ts"
import {
	completeClaudeSubscriptionLogin,
	resolveClaudeCredential,
	startClaudeSubscriptionLogin
} from "#/client/auth.ts"
import { consumeClaudeSseStream } from "#/client/messages-stream.ts"
import { streamClaudeMessage, withTrailingCacheControl } from "#/client/messages.ts"
import {
	canonicalStringify,
	CLAUDE_IDENTITY,
	encodeSubscriptionWireBody,
	padForGzip
} from "#/client/subscription-wire.ts"
import { xxh64 } from "#/client/xxh64.ts"
import { buildClaudeEnvironmentMessage, buildGitStatusReminder, USER_UPDATE_NUDGE } from "#/environment.ts"
import { historyToClaudeMessages } from "#/history.ts"
import { buildClaudeSystemBlocks } from "#/prompts.ts"
import {
	consumeWorkingDirectoryUpdate,
	createClaudeToolSession,
	executeClaudeTool,
	getNativeClaudeTools
} from "#/tools/registry.ts"
import { execFile } from "node:child_process"
import { hash } from "node:crypto"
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

const CapturedMessageSchema = z.object({
	role: z.string(),
	content: z.array(z.record(z.string(), z.unknown()))
})

const CapturedBodySchema = z.object({
	messages: z.array(CapturedMessageSchema),
	output_config: z.object({ effort: z.string() }).optional()
})

const ExecErrorSchema = z.object({
	code: z.number().optional()
})

const UpstreamManifest = z.object({
	version: z.string(),
	artifacts: z.array(z.object({ path: z.string(), sha256: z.string() }))
})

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

function sseResponse(events: readonly { event: string; data: unknown }[]): Response {
	const payload = events.map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`).join("")
	return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function createMemoryEnv(files = new Map<string, string>()): HarnessToolEnvironment {
	return {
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
}

describe("Claude upstream artifact integrity", () => {
	it("verifies pinned SHA-256 hashes in prompts/upstream.json and model-aware prompts/tools", () => {
		const manifest = UpstreamManifest.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		expect(manifest.version).toBe("2.1.346")
		expect(manifest.artifacts.map((entry) => entry.path)).toEqual([
			"prompts/claude-code-system.json",
			"prompts/bash-first.json",
			"prompts/bash-platform.json",
			"tools/upstream.json"
		])
		for (const artifact of manifest.artifacts) {
			const digest = hash("sha256", readFileSync(join(PKG_ROOT, artifact.path)), "hex")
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
	it("matches XXH64 vectors, skips <system-reminder> for prompt fingerprint, handles UTF-16 emojis, and pads gzip", () => {
		expect(xxh64(new Uint8Array(), 0n)).toBe(0xef_46_db_37_51_d8_e9_99n)
		expect(xxh64(Buffer.from("hello", "utf8"), 0n)).toBe(0x26_c7_82_7d_88_9f_6d_a3n)
		expect(canonicalStringify({ beta: 1, text: "hi", type: "text", alpha: 2 })).toBe(
			'{"type":"text","text":"hi","beta":1,"alpha":2}'
		)

		// Matches live claude@2.1.346's exact 47c fingerprint for "Run the steps." even with # gitStatus prepended.
		const body = encodeSubscriptionWireBody(
			{
				model: "claude-opus-5-5",
				max_tokens: 1024,
				system: [{ text: "Custom", type: "text" }],
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "<system-reminder>\n# gitStatus\n</system-reminder>" },
							{ type: "text", text: "Run the steps." }
						]
					}
				]
			},
			{ accountUuid: "acct-1", sessionId: "conv_123" }
		)
		expect(body).toContain("x-anthropic-billing-header: cc_version=2.1.346.47c; cc_entrypoint=cli;")
		expect(body).toMatch(/cch=[0-9a-f]{5};/u)
		expect(body).toContain(CLAUDE_IDENTITY)

		// Emoji surrogate pairs at UTF-16 indices 4/7/20 must not throw or diverge from UTF-16 indexing.
		const emojiPrompt = "hi 🚀🚀🚀 test prompt with emoji 🚀"
		const expectedSel = [4, 7, 20].map((idx) => emojiPrompt[idx] ?? "0").join("")
		const expectedFp = hash("sha256", `59cf53e54c78${expectedSel}2.1.346`, "hex").slice(0, 3)
		const emojiBody = encodeSubscriptionWireBody(
			{
				model: "claude-opus-5-5",
				max_tokens: 1024,
				system: [],
				messages: [{ role: "user", content: emojiPrompt }]
			},
			{ sessionId: "conv_emoji" }
		)
		expect(emojiBody).toContain(`cc_version=2.1.346.${expectedFp};`)

		const padded = Buffer.from(padForGzip(body)).toString("utf8")
		expect(padded.length).toBeGreaterThan(body.length)
		expect(padded.length).toBeLessThanOrEqual(body.length + 257)
		expect(padded.trimEnd()).toBe(body)
	})
})

describe("Claude SSE stream parsing & message retries", () => {
	it("yields live thinking/text/redacted_thinking events, merges full usage, and decodes chunked/empty tool JSON", async () => {
		const res = sseResponse([
			{
				event: "message_start",
				data: {
					type: "message_start",
					message: {
						usage: {
							input_tokens: 100,
							cache_read_input_tokens: 50,
							cache_creation_input_tokens: 25
						}
					}
				}
			},
			{ event: "ping", data: { type: "ping" } },
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "thinking" } }
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } }
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_1" } }
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: 1,
					content_block: { type: "redacted_thinking", data: "opaque_blob" }
				}
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 2, content_block: { type: "text" } }
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Hi" } }
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: 3,
					content_block: { type: "tool_use", id: "t1", name: "Read" }
				}
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: 3,
					delta: { type: "input_json_delta", partial_json: '{"file' }
				}
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: 3,
					delta: { type: "input_json_delta", partial_json: '_path":"a.txt"}' }
				}
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 3 } },
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: 4,
					content_block: { type: "tool_use", id: "t2", name: "Bash" }
				}
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 4 } },
			{
				event: "message_delta",
				data: { type: "message_delta", usage: { output_tokens: 42 } }
			},
			{ event: "message_stop", data: { type: "message_stop" } }
		])

		if (res.body === null) {
			throw new Error("expected body")
		}
		const stream = consumeClaudeSseStream(res.body)
		const events: unknown[] = []
		const collected: { result?: Awaited<ReturnType<typeof stream.next>>["value"] } = {}
		for (;;) {
			const step = await stream.next()
			if (step.done === true) {
				collected.result = step.value
				break
			}
			events.push(step.value)
		}

		expect(events).toEqual([
			{ type: "thinking_start", index: 0 },
			{ type: "thinking_delta", index: 0, delta: "Step 1" },
			{ type: "thinking_end", index: 0, thinking: "Step 1", signature: "sig_1" },
			{ type: "redacted_thinking", index: 1, data: "opaque_blob" },
			{ type: "text_start", index: 2 },
			{ type: "text_delta", index: 2, delta: "Hi" },
			{ type: "text_end", index: 2, text: "Hi" }
		])
		expect(collected.result).toEqual({
			content: [
				{ type: "thinking", thinking: "Step 1", signature: "sig_1" },
				{ type: "redacted_thinking", data: "opaque_blob" },
				{ type: "text", text: "Hi" },
				{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.txt" } },
				{ type: "tool_use", id: "t2", name: "Bash", input: {} }
			],
			usage: { input_tokens: 175, cached_tokens: 50, output_tokens: 42 }
		})
	})

	it("throws on mid-stream SSE error events and truncated streams before message_stop", async () => {
		const errRes = sseResponse([
			{ event: "error", data: { type: "error", error: { type: "overloaded_error", message: "try later" } } }
		])
		await expect(async () => {
			if (errRes.body !== null) {
				for await (const ev of consumeClaudeSseStream(errRes.body)) {
					expect(ev).toBeDefined()
				}
			}
		}).rejects.toThrow("Claude stream error (overloaded_error): try later")

		const truncatedRes = sseResponse([
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "text" } }
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cut" } }
			}
		])
		await expect(async () => {
			if (truncatedRes.body !== null) {
				for await (const ev of consumeClaudeSseStream(truncatedRes.body)) {
					expect(ev).toBeDefined()
				}
			}
		}).rejects.toThrow("Claude SSE stream ended before message_stop")
	})

	it("honors x-should-retry, retry-after-ms, 529 retries, null body errors, and cacheable-block trailing markers", async () => {
		// 529 with retry-after-ms=0 retries and succeeds
		let attempts = 0
		const retryFetch: typeof fetch = () => {
			attempts += 1
			if (attempts === 1) {
				return Promise.resolve(new Response("overloaded", { status: 529, headers: { "retry-after-ms": "0" } }))
			}
			return Promise.resolve(sseResponse([{ event: "message_stop", data: { type: "message_stop" } }]))
		}
		const auth = {
			mode: "api-key" as const,
			endpoint: "https://api.example.test/v1/messages?beta=true",
			headers: { "x-api-key": "k" }
		}
		const stream = streamClaudeMessage({
			auth,
			sessionId: "s1",
			model: "claude-opus-5-5",
			system: [],
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			tools: [],
			fetchImpl: retryFetch
		})
		for await (const ev of stream) {
			expect(ev).toBeDefined()
		}
		expect(attempts).toBe(2)

		// X-should-retry: false suppresses retry even on 500
		let noRetryAttempts = 0
		const noRetryFetch: typeof fetch = () => {
			noRetryAttempts += 1
			return Promise.resolve(new Response("fatal", { status: 500, headers: { "x-should-retry": "false" } }))
		}
		await expect(async () => {
			const gen = streamClaudeMessage({
				auth,
				sessionId: "s1",
				model: "claude-opus-5-5",
				system: [],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
				tools: [],
				fetchImpl: noRetryFetch
			})
			await gen.next()
		}).rejects.toThrow("HTTP 500")
		expect(noRetryAttempts).toBe(1)

		// Null response body throws
		await expect(async () => {
			const gen = streamClaudeMessage({
				auth,
				sessionId: "s1",
				model: "claude-opus-5-5",
				system: [],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
				tools: [],
				fetchImpl: () => Promise.resolve(new Response(undefined, { status: 204 }))
			})
			await gen.next()
		}).rejects.toThrow("did not contain a readable stream body")

		// WithTrailingCacheControl skips thinking, redacted_thinking, and empty text blocks
		const marked = withTrailingCacheControl([
			{ role: "user", content: [{ type: "text", text: "prompt" }] },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm", signature: "sig" },
					{ type: "redacted_thinking", data: "opaque" },
					{ type: "text", text: "" }
				]
			}
		])
		expect(marked[0]?.content[0]).toEqual({ type: "text", text: "prompt", cache_control: { type: "ephemeral" } })
		expect(marked[1]?.content[2]).toEqual({ type: "text", text: "" })
	})
})

describe("Claude OAuth & auth flows", () => {
	it("builds PKCE login URL, strips #state during code exchange, refreshes expiring tokens, and normalizes baseUrl", async () => {
		const login = startClaudeSubscriptionLogin()
		const url = new URL(login.authorizeUrl)
		expect(url.origin + url.pathname).toBe("https://claude.com/cai/oauth/authorize")
		expect(url.searchParams.get("code")).toBe("true")
		expect(url.searchParams.get("code_challenge_method")).toBe("S256")
		expect(url.searchParams.get("state")).toBe(login.state)
		expect(url.searchParams.get("scope")).toContain("user:inference")

		const exchangeCaptured: { body?: string } = {}
		const exchanged = await completeClaudeSubscriptionLogin(
			{ code: " auth_code_123#ignored_state ", verifier: login.verifier, state: login.state },
			(_input, init) => {
				if (typeof init?.body === "string") {
					exchangeCaptured.body = init.body
				}
				return Promise.resolve(
					Response.json(
						{ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 },
						{ status: 200 }
					)
				)
			}
		)
		expect(exchanged.accessToken).toBe("at_new")
		expect(exchanged.refreshToken).toBe("rt_new")
		expect(JSON.parse(exchangeCaptured.body ?? "{}")).toMatchObject({
			grant_type: "authorization_code",
			code: "auth_code_123",
			state: login.state,
			code_verifier: login.verifier
		})

		// Proactive refresh retains prior refreshToken when server omits rotated one
		const persisted: { accessToken?: string; refreshToken?: string } = {}
		const refreshed = await resolveClaudeCredential(
			{
				type: "oauth",
				accessToken: "old_at",
				refreshToken: "keep_rt",
				providerAccountId: "acct-9",
				expiresAt: Date.now() + 60_000,
				onTokenRefresh: (tokens) => {
					persisted.accessToken = tokens.accessToken
					persisted.refreshToken = tokens.refreshToken
					return Promise.resolve()
				}
			},
			() => Promise.resolve(Response.json({ access_token: "rotated_at", expires_in: 7200 }, { status: 200 }))
		)
		expect(refreshed.headers.authorization).toBe("Bearer rotated_at")
		expect(persisted).toEqual({ accessToken: "rotated_at", refreshToken: "keep_rt" })

		// Fresh token skips refresh completely
		let freshFetchCalled = false
		const fresh = await resolveClaudeCredential(
			{
				type: "oauth",
				accessToken: "still_good",
				refreshToken: "rt",
				expiresAt: Date.now() + 3_600_000
			},
			() => {
				freshFetchCalled = true
				return Promise.reject(new Error("should not refresh"))
			}
		)
		expect(freshFetchCalled).toBe(false)
		expect(fresh.headers.authorization).toBe("Bearer still_good")

		// API key strips trailing slash from custom baseUrl
		const apiAuth = await resolveClaudeCredential(
			{ type: "api_key", apiKey: "sk-1", baseUrl: "https://proxy.example.test/" },
			fetch
		)
		expect(apiAuth.endpoint).toBe("https://proxy.example.test/v1/messages?beta=true")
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

describe("Claude native tools (file-state, persistent Bash cwd, and edge cases)", () => {
	it("tracks Read/Edit/Write file state, handles all Read/Edit/Write edge cases, and persists/resets Bash cwd", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "cantos-claude-tools-")))
		try {
			mkdirSync(join(root, "sub"), { recursive: true })
			writeFileSync(join(root, "a.txt"), "hello\n", "utf8")
			writeFileSync(join(root, "c.txt"), "x\n", "utf8")
			writeFileSync(join(root, "empty.txt"), "", "utf8")
			writeFileSync(join(root, "multi.txt"), "foo\nfoo\nbar\n", "utf8")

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

			// Read edge cases: full read, empty file, offset past EOF, partial read does NOT mark seenFiles, missing file
			expect(await executeClaudeTool({ name: "Read", input: { file_path: join(root, "a.txt") } }, deps)).toEqual({
				output: "1\thello\n2\t",
				isError: false
			})
			expect(
				await executeClaudeTool({ name: "Read", input: { file_path: join(root, "empty.txt") } }, deps)
			).toEqual({
				output: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
				isError: false
			})
			expect(
				await executeClaudeTool({ name: "Read", input: { file_path: join(root, "a.txt"), offset: 10 } }, deps)
			).toEqual({
				output: "<system-reminder>Warning: the file exists but is shorter than the provided offset (10). The file has 2 lines.</system-reminder>",
				isError: false
			})
			expect(
				await executeClaudeTool(
					{ name: "Read", input: { file_path: join(root, "multi.txt"), offset: 1, limit: 2 } },
					deps
				)
			).toEqual({ output: "1\tfoo\n2\tfoo", isError: false })
			expect(deps.session.seenFiles.has(join(root, "multi.txt"))).toBe(false)
			const missingRead = await executeClaudeTool(
				{ name: "Read", input: { file_path: join(root, "nope.txt") } },
				deps
			)
			expect(missingRead.isError).toBe(true)
			expect(missingRead.output).toContain("<tool_use_error>")

			// Edit: seen vs unseen vs externally modified, errors, replace_all, and $& literal replacement
			const editReadRes = await executeClaudeTool(
				{
					name: "Edit",
					input: { file_path: join(root, "a.txt"), old_string: "hello", new_string: "bye $& $$" }
				},
				deps
			)
			expect(editReadRes.output).toBe(
				`The file ${join(root, "a.txt")} has been updated successfully. (file state is current in your context — no need to Read it back)`
			)
			expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("bye $& $$\n")

			// External change invalidates seenFiles digest
			writeFileSync(join(root, "a.txt"), "external\n", "utf8")
			const editStaleRes = await executeClaudeTool(
				{
					name: "Edit",
					input: { file_path: join(root, "a.txt"), old_string: "external", new_string: "fresh" }
				},
				deps
			)
			expect(editStaleRes.output).toBe(`The file ${join(root, "a.txt")} has been updated successfully.`)

			const editUnreadRes = await executeClaudeTool(
				{ name: "Edit", input: { file_path: join(root, "c.txt"), old_string: "x", new_string: "y" } },
				deps
			)
			expect(editUnreadRes.output).toBe(`The file ${join(root, "c.txt")} has been updated successfully.`)

			expect(
				await executeClaudeTool(
					{ name: "Edit", input: { file_path: join(root, "c.txt"), old_string: "y", new_string: "y" } },
					deps
				)
			).toEqual({
				output: "<tool_use_error>No changes to make: old_string and new_string are exactly the same.</tool_use_error>",
				isError: true
			})
			expect(
				await executeClaudeTool(
					{ name: "Edit", input: { file_path: join(root, "c.txt"), old_string: "", new_string: "z" } },
					deps
				)
			).toEqual({
				output: "<tool_use_error>Cannot create new file - file already exists.</tool_use_error>",
				isError: true
			})
			expect(
				await executeClaudeTool(
					{
						name: "Edit",
						input: { file_path: join(root, "empty.txt"), old_string: "", new_string: "seeded\n" }
					},
					deps
				)
			).toMatchObject({ isError: false })
			expect(readFileSync(join(root, "empty.txt"), "utf8")).toBe("seeded\n")

			const dupErr = await executeClaudeTool(
				{ name: "Edit", input: { file_path: join(root, "multi.txt"), old_string: "foo", new_string: "baz" } },
				deps
			)
			expect(dupErr.isError).toBe(true)
			expect(dupErr.output).toContain("Found 2 matches")
			const replaceAllRes = await executeClaudeTool(
				{
					name: "Edit",
					input: {
						file_path: join(root, "multi.txt"),
						old_string: "foo",
						new_string: "baz",
						replace_all: true
					}
				},
				deps
			)
			expect(replaceAllRes.output).toBe(
				`The file ${join(root, "multi.txt")} has been updated. All occurrences were successfully replaced.`
			)
			expect(readFileSync(join(root, "multi.txt"), "utf8")).toBe("baz\nbaz\nbar\n")

			// Write create vs overwrite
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

			// Bash: empty command, no output, persistent cd, non-zero exit does NOT change cwd, escape reset, stderr + truncation, background, unsupported tool
			expect(await executeClaudeTool({ name: "Bash", input: { command: "   " } }, deps)).toEqual({
				output: "<tool_use_error>Bash requires a non-empty command string</tool_use_error>",
				isError: true
			})
			expect(await executeClaudeTool({ name: "Bash", input: { command: "true" } }, deps)).toEqual({
				output: "(Bash completed with no output)",
				isError: false
			})
			expect(await executeClaudeTool({ name: "Bash", input: { command: "cd sub && pwd" } }, deps)).toEqual({
				output: join(root, "sub"),
				isError: false
			})
			expect(consumeWorkingDirectoryUpdate(deps.session)).toEqual({ prev: root, next: join(root, "sub") })
			expect(await executeClaudeTool({ name: "Bash", input: { command: "cd .. && exit 2" } }, deps)).toEqual({
				output: "Exit code 2",
				isError: true
			})
			expect(deps.session.cwd).toBe(join(root, "sub"))
			expect(await executeClaudeTool({ name: "Bash", input: { command: "cd /tmp && pwd" } }, deps)).toEqual({
				output: `/tmp\nShell cwd was reset to ${root}`,
				isError: false
			})
			expect(consumeWorkingDirectoryUpdate(deps.session)).toEqual({ prev: join(root, "sub"), next: root })
			expect(
				await executeClaudeTool(
					{ name: "Bash", input: { command: String.raw`printf '\n  out  \n'; printf 'err\n' >&2` } },
					deps
				)
			).toEqual({ output: "  out\nerr", isError: false })

			const huge = await executeClaudeTool(
				{ name: "Bash", input: { command: "node -e 'process.stdout.write(\"x\".repeat(35000))'" } },
				deps
			)
			expect(huge.isError).toBe(false)
			expect(huge.output).toContain("... [5000 characters truncated] ...")

			const bg = await executeClaudeTool(
				{ name: "Bash", input: { command: "echo bg", run_in_background: true, timeout: 9_999_999 } },
				deps
			)
			expect(bg).toEqual({ output: "Command moved to background as task task_1.", isError: false })

			expect(await executeClaudeTool({ name: "UnknownTool", input: {} }, deps)).toEqual({
				output: "<tool_use_error>unsupported Claude tool UnknownTool</tool_use_error>",
				isError: true
			})
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("clamps Bash timeouts and returns foreground timeout errors instead of backgrounding", async () => {
		const seenTimeouts: (number | undefined)[] = []
		const slowEnv: HarnessToolEnvironment = {
			rootDir: "/workspace",
			exec: (_command, opts) => {
				seenTimeouts.push(opts?.timeoutMs)
				return Promise.resolve({ stdout: "", stderr: "timed out", exitCode: 124 })
			},
			readFile: () => Promise.reject(new Error("ENOENT")),
			writeFile: () => Promise.resolve(),
			listFiles: () => Promise.resolve([])
		}
		const deps = {
			env: slowEnv,
			tasks: new BackgroundTaskRegistry(),
			session: createClaudeToolSession("/workspace")
		}
		const fgRes = await executeClaudeTool({ name: "Bash", input: { command: "sleep 99", timeout: 999_999 } }, deps)
		expect(seenTimeouts[0]).toBe(600_000)
		expect(fgRes).toEqual({ output: "Exit code 124\ntimed out", isError: true })

		const bgRes = await executeClaudeTool(
			{ name: "Bash", input: { command: "sleep 99", run_in_background: true, timeout: 99_999_999 } },
			deps
		)
		expect(seenTimeouts[1]).toBe(7_200_000)
		expect(bgRes.output).toContain("Command moved to background")
	})
})

describe("createClaudeHarnessAdapter", () => {
	it("runs multi-round native tools over unified history (with redacted_thinking and Codex items) and reports total usage", async () => {
		const files = new Map<string, string>([["/workspace/hello.txt", "hello world\n"]])
		const virtualEnv = createMemoryEnv(files)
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
						data: { type: "content_block_start", index: 0, content_block: { type: "text" } }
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
			thinking: "xhigh",
			history: [
				{
					id: "i0",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Hi" }],
					created_at: now
				},
				{
					id: "r0",
					type: "reasoning",
					summary: "",
					redacted_data: "opaque_turn0",
					provider: { type: "claude", model: "claude-opus-5-5", account_id: "acct_claude_1" },
					created_at: now
				},
				{
					id: "i1",
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Hello from Codex!" }],
					provider: { type: "codex", model: "gpt-6.2-sol", account_id: "acct_codex_1" },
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
		expect(bodies[0]?.output_config).toEqual({ effort: "xhigh" })
		expect(bodies[0]?.messages[2]?.content[0]).toEqual({ type: "redacted_thinking", data: "opaque_turn0" })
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
		expect(completed?.usage).toMatchObject({ input_tokens: 260, output_tokens: 35, cached_tokens: 20 })
	})

	it("streams text deltas live before message_stop arrives", async () => {
		const encoder = new TextEncoder()
		const state: { controller?: ReadableStreamDefaultController<Uint8Array> } = {}
		const liveStream = new ReadableStream<Uint8Array>({
			start(controller) {
				state.controller = controller
				controller.enqueue(
					encoder.encode(
						`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text" } })}\n\n` +
							`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "live!" } })}\n\n`
					)
				)
			}
		})
		const adapter = createClaudeHarnessAdapter({
			fetchImpl: () =>
				Promise.resolve(
					new Response(liveStream, { status: 200, headers: { "content-type": "text/event-stream" } })
				)
		})
		const gen = adapter.streamResponse({
			responseId: "resp_live",
			conversationId: "conv_live",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "hi" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: new AbortController().signal
		})

		const iter = gen[Symbol.asyncIterator]()
		const first = await iter.next()
		expect(first.value).toMatchObject({ type: "response.created" })
		const second = await iter.next()
		expect(second.value).toMatchObject({ type: "response.output_item.added" })
		const third = await iter.next()
		expect(third.value).toMatchObject({ type: "response.output_text.delta", delta: "live!" })

		// Stream is still open; now finish it and verify completion
		state.controller?.enqueue(
			encoder.encode(
				`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
			)
		)
		state.controller?.close()
		const rest: ResponseStreamEvent[] = []
		let next = await iter.next()
		while (next.done !== true) {
			rest.push(next.value)
			next = await iter.next()
		}
		expect(rest.at(-1)).toMatchObject({ type: "response.completed", status: "completed" })
	})

	it("handles abort cancellation, mid-turn HTTP failure, silent-round nudge reset, history is_error rules, and git main-branch detection", async () => {
		// Pre-aborted signal yields cancelled
		const ac = new AbortController()
		ac.abort()
		const cancelAdapter = createClaudeHarnessAdapter({ fetchImpl: () => Promise.reject(new Error("unreachable")) })
		const cancelEvents: ResponseStreamEvent[] = []
		for await (const ev of cancelAdapter.streamResponse({
			responseId: "resp_cancel",
			conversationId: "conv_cancel",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "hi" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: ac.signal
		})) {
			cancelEvents.push(ev)
		}
		expect(cancelEvents.at(-1)).toMatchObject({ type: "response.completed", status: "cancelled" })

		// Mid-turn error preserves round-1 usage and emits status: failed
		let failRound = 0
		const failAdapter = createClaudeHarnessAdapter({
			fetchImpl: () => {
				failRound += 1
				if (failRound === 1) {
					return Promise.resolve(
						sseResponse([
							{
								event: "message_start",
								data: { type: "message_start", message: { usage: { input_tokens: 40 } } }
							},
							{
								event: "content_block_start",
								data: {
									type: "content_block_start",
									index: 0,
									content_block: { type: "tool_use", id: "t1", name: "Bash" }
								}
							},
							{
								event: "content_block_delta",
								data: {
									type: "content_block_delta",
									index: 0,
									delta: { type: "input_json_delta", partial_json: '{"command":"echo hi"}' }
								}
							},
							{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
							{ event: "message_delta", data: { type: "message_delta", usage: { output_tokens: 12 } } },
							{ event: "message_stop", data: { type: "message_stop" } }
						])
					)
				}
				return Promise.resolve(new Response("bad request", { status: 400 }))
			}
		})
		const failEvents: ResponseStreamEvent[] = []
		for await (const ev of failAdapter.streamResponse({
			responseId: "resp_fail",
			conversationId: "conv_fail",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "hi" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: new AbortController().signal
		})) {
			failEvents.push(ev)
		}
		expect(failEvents.at(-1)).toMatchObject({
			type: "response.completed",
			status: "failed",
			usage: { input_tokens: 40, output_tokens: 12 }
		})

		// Visible text + tool_use resets the 5-silent-round nudge counter
		let nudgeRound = 0
		const sentBodies: z.infer<typeof CapturedBodySchema>[] = []
		const nudgeAdapter = createClaudeHarnessAdapter({
			fetchImpl: (_input, init) => {
				nudgeRound += 1
				if (typeof init?.body === "string") {
					sentBodies.push(CapturedBodySchema.parse(JSON.parse(init.body)))
				}
				if (nudgeRound <= 5) {
					const events: { event: string; data: unknown }[] = []
					if (nudgeRound === 3) {
						events.push(
							{
								event: "content_block_start",
								data: { type: "content_block_start", index: 0, content_block: { type: "text" } }
							},
							{
								event: "content_block_delta",
								data: {
									type: "content_block_delta",
									index: 0,
									delta: { type: "text_delta", text: "Update" }
								}
							},
							{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } }
						)
					}
					const toolIdx = nudgeRound === 3 ? 1 : 0
					events.push(
						{
							event: "content_block_start",
							data: {
								type: "content_block_start",
								index: toolIdx,
								content_block: { type: "tool_use", id: `t${nudgeRound}`, name: "Bash" }
							}
						},
						{
							event: "content_block_delta",
							data: {
								type: "content_block_delta",
								index: toolIdx,
								delta: { type: "input_json_delta", partial_json: '{"command":"true"}' }
							}
						},
						{ event: "content_block_stop", data: { type: "content_block_stop", index: toolIdx } },
						{ event: "message_stop", data: { type: "message_stop" } }
					)
					return Promise.resolve(sseResponse(events))
				}
				return Promise.resolve(sseResponse([{ event: "message_stop", data: { type: "message_stop" } }]))
			}
		})
		for await (const ev of nudgeAdapter.streamResponse({
			responseId: "resp_nudge",
			conversationId: "conv_nudge",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "go" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: new AbortController().signal
		})) {
			expect(ev).toBeDefined()
		}
		expect(JSON.stringify(sentBodies.at(-1)?.messages)).not.toContain(USER_UPDATE_NUDGE)

		// HistoryToClaudeMessages matches live is_error presence rules (Bash keeps is_error: false; Read omits it)
		const replayed = historyToClaudeMessages([
			{
				id: "fc1",
				type: "function_call",
				call_id: "c_read",
				name: "Read",
				arguments: '{"file_path":"/a"}',
				provider: { type: "claude", model: "claude-opus-5-5", account_id: "a1" },
				created_at: 1
			},
			{
				id: "fc2",
				type: "function_call",
				call_id: "c_bash",
				name: "Bash",
				arguments: '{"command":"echo ok"}',
				provider: { type: "claude", model: "claude-opus-5-5", account_id: "a1" },
				created_at: 1
			},
			{
				id: "fo1",
				type: "function_call_output",
				call_id: "c_read",
				output: "1\thi",
				is_error: false,
				created_at: 1
			},
			{ id: "fo2", type: "function_call_output", call_id: "c_bash", output: "ok", is_error: false, created_at: 1 }
		])
		expect(replayed[1]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "c_read", content: "1\thi" },
				{ type: "tool_result", tool_use_id: "c_bash", content: "ok", is_error: false }
			]
		})

		// BuildGitStatusReminder resolves origin/HEAD via single git for-each-ref query
		const gitMockEnv: HarnessToolEnvironment = {
			rootDir: "/repo",
			exec: (cmd) => {
				if (cmd.includes("--is-inside-work-tree")) {
					return Promise.resolve({ stdout: "true\n", stderr: "", exitCode: 0 })
				}
				if (cmd.includes("--abbrev-ref HEAD")) {
					return Promise.resolve({ stdout: "feat/test\n", stderr: "", exitCode: 0 })
				}
				if (cmd.includes("for-each-ref")) {
					return Promise.resolve({
						stdout: "refs/remotes/origin/HEAD refs/remotes/origin/develop\nrefs/remotes/origin/master \n",
						stderr: "",
						exitCode: 0
					})
				}
				if (cmd.includes("status --short")) {
					return Promise.resolve({ stdout: "", stderr: "", exitCode: 0 })
				}
				if (cmd.includes("log --oneline")) {
					return Promise.resolve({ stdout: "abc1234 init\n", stderr: "", exitCode: 0 })
				}
				return Promise.resolve({ stdout: "", stderr: "", exitCode: 1 })
			},
			readFile: () => Promise.reject(new Error("ENOENT")),
			writeFile: () => Promise.resolve(),
			listFiles: () => Promise.resolve([])
		}
		const gitInfo = await buildGitStatusReminder(gitMockEnv)
		expect(gitInfo.isGitRepo).toBe(true)
		expect(gitInfo.reminder).toContain("Main branch (you will usually use this for PRs): develop")

		// MAX_TOOL_ROUNDS cap stops runaway tool loops cleanly at 48 rounds
		let loopRound = 0
		const loopAdapter = createClaudeHarnessAdapter({
			fetchImpl: () => {
				loopRound += 1
				return Promise.resolve(
					sseResponse([
						{
							event: "content_block_start",
							data: {
								type: "content_block_start",
								index: 0,
								content_block: { type: "tool_use", id: `loop_${loopRound}`, name: "Bash" }
							}
						},
						{
							event: "content_block_delta",
							data: {
								type: "content_block_delta",
								index: 0,
								delta: { type: "input_json_delta", partial_json: '{"command":"true"}' }
							}
						},
						{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
						{ event: "message_stop", data: { type: "message_stop" } }
					])
				)
			}
		})
		const loopEvents: ResponseStreamEvent[] = []
		for await (const ev of loopAdapter.streamResponse({
			responseId: "resp_cap",
			conversationId: "conv_cap",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "loop" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: new AbortController().signal
		})) {
			loopEvents.push(ev)
		}
		expect(loopRound).toBe(48)
		expect(loopEvents.at(-1)).toMatchObject({ type: "response.completed", status: "completed" })

		// Parallel tool calls emit all function_call items before any function_call_output to preserve Turn 2 message boundaries
		let batchRound = 0
		const batchAdapter = createClaudeHarnessAdapter({
			fetchImpl: () => {
				batchRound += 1
				if (batchRound === 1) {
					return Promise.resolve(
						sseResponse([
							{
								event: "content_block_start",
								data: {
									type: "content_block_start",
									index: 0,
									content_block: { type: "tool_use", id: "b1", name: "Bash" }
								}
							},
							{
								event: "content_block_delta",
								data: {
									type: "content_block_delta",
									index: 0,
									delta: { type: "input_json_delta", partial_json: '{"command":"true"}' }
								}
							},
							{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
							{
								event: "content_block_start",
								data: {
									type: "content_block_start",
									index: 1,
									content_block: { type: "tool_use", id: "b2", name: "Bash" }
								}
							},
							{
								event: "content_block_delta",
								data: {
									type: "content_block_delta",
									index: 1,
									delta: { type: "input_json_delta", partial_json: '{"command":"true"}' }
								}
							},
							{ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
							{ event: "message_stop", data: { type: "message_stop" } }
						])
					)
				}
				return Promise.resolve(sseResponse([{ event: "message_stop", data: { type: "message_stop" } }]))
			}
		})
		const doneTypes: string[] = []
		for await (const ev of batchAdapter.streamResponse({
			responseId: "resp_batch",
			conversationId: "conv_batch",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "k" },
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "batch" }],
					created_at: 1
				}
			],
			virtualEnv: createMemoryEnv(),
			abortSignal: new AbortController().signal
		})) {
			if (ev.type === "response.output_item.done") {
				doneTypes.push(ev.item.type)
			}
		}
		expect(doneTypes).toEqual(["function_call", "function_call", "function_call_output", "function_call_output"])
	})
})
