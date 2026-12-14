import { createClaudeHarnessAdapter } from "#/adapter.ts"
import { streamClaudeMessage } from "#/client/messages.ts"
import { CLAUDE_CODE_VERSION, CLAUDE_IDENTITY } from "#/client/subscription-wire.ts"
import { xxh64 } from "#/client/xxh64.ts"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import type { HarnessRunContext, HarnessToolEnvironment } from "@cantos/core"

import {
	buildClaudeSseFrames,
	CLAUDE_PARITY_MODELS,
	CLAUDE_PARITY_PROMPT,
	type ClaudeParityFixture,
	resolveParityStep,
	seedParityGitWorkspace
} from "../../../scripts/upstream/capture-claude.ts"
import {
	assertFactParity,
	type CapturedHttpRequest,
	captureFetchRequest,
	diffParityFacts,
	extractRequestFacts,
	isPlainRecord,
	readMiseToolVersion
} from "../../../scripts/upstream/index.ts"

const PKG_ROOT = dirname(import.meta.dirname)
const LIVE_UPSTREAM = process.env.CANTOS_LIVE_UPSTREAM === "1"

const CapturedHttpRequestSchema = z.object({
	round: z.number(),
	method: z.string(),
	path: z.string(),
	headers: z.record(z.string(), z.string()),
	body: z.record(z.string(), z.unknown())
})

const ClaudeParityFixtureSchema = z.object({
	harness: z.literal("claude"),
	cliVersion: z.string(),
	prompt: z.string(),
	tools: z.string(),
	files: z.record(z.string(), z.string()),
	script: z.array(z.tuple([z.string(), z.record(z.string(), z.unknown())])),
	models: z.record(
		z.string(),
		z.object({
			steps: z.boolean(),
			requests: z.array(CapturedHttpRequestSchema)
		})
	)
})

const DocumentedDiffSchema = z.object({
	reason: z.string(),
	upstream: z.string(),
	emulated: z.string()
})

const DifferencesSchema = z.record(z.string(), DocumentedDiffSchema)

const UpstreamManifestSchema = z.object({
	version: z.string(),
	artifacts: z.array(z.object({ path: z.string(), sha256: z.string() }))
})

const WirePayloadSchema = z.object({
	system: z.array(
		z.object({ type: z.string(), text: z.string(), cache_control: z.record(z.string(), z.unknown()).optional() })
	),
	metadata: z.object({ user_id: z.string() })
})

const MessageListSchema = z.array(z.record(z.string(), z.unknown()))

const ExecErrorSchema = z.object({
	code: z.number().optional()
})

function sseResponseFromFrames(frames: readonly string[]): Response {
	const encoder = new TextEncoder()
	const payload = frames.join("")
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(payload))
			controller.close()
		}
	})
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function runLocalBash(
	command: string,
	opts: { cwd: string; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	return new Promise((resolve) => {
		execFile(
			"/bin/bash",
			["-c", command],
			{
				cwd: opts.cwd,
				timeout: opts.timeoutMs,
				env: {
					PATH: process.env.PATH,
					HOME: opts.cwd,
					TERM: "dumb",
					SHELL: "/bin/bash",
					LANG: "C.UTF-8",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_NOSYSTEM: "1"
				}
			},
			(error, stdout, stderr) => {
				if (error === null) {
					resolve({ stdout, stderr, exitCode: 0 })
					return
				}
				const parsed = ExecErrorSchema.safeParse(error)
				resolve({ stdout, stderr, exitCode: parsed.success ? (parsed.data.code ?? 1) : 1 })
			}
		)
	})
}

function createLocalGitVirtualEnv(workspaceDir: string): HarnessToolEnvironment {
	return {
		rootDir: workspaceDir,
		exec: (command, opts) => runLocalBash(command, { cwd: opts?.cwd ?? workspaceDir, timeoutMs: opts?.timeoutMs }),
		readFile: (path) => Promise.resolve(readFileSync(path, "utf8")),
		writeFile: (path, content) => {
			writeFileSync(path, content, "utf8")
			return Promise.resolve()
		},
		listFiles: () => Promise.resolve([])
	}
}

function countToolUsesInBody(body: Record<string, unknown>): number {
	const { messages } = body
	if (!Array.isArray(messages)) {
		return 0
	}
	let count = 0
	for (const msg of messages) {
		if (isPlainRecord(msg) && msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (isPlainRecord(block) && block.type === "tool_use") {
					count += 1
				}
			}
		}
	}
	return count
}

async function runScriptedEmulatedModel(opts: {
	model: string
	steps: boolean
	credential: HarnessRunContext["credential"]
	thinking?: HarnessRunContext["thinking"]
}): Promise<{
	captured: CapturedHttpRequest[]
	rawBodies: (string | Uint8Array | undefined)[]
	rawHeaders: Record<string, string>[]
	finalFiles: Record<string, string>
}> {
	const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "cantos-claude-emulated-")))
	try {
		seedParityGitWorkspace(workspaceDir)
		const virtualEnv = createLocalGitVirtualEnv(workspaceDir)
		const captured: CapturedHttpRequest[] = []
		const rawBodies: (string | Uint8Array | undefined)[] = []
		const rawHeaders: Record<string, string>[] = []
		let round = 0

		const mockFetch: typeof fetch = (input, init) => {
			round += 1
			const recorded = captureFetchRequest(input, init, { round, cwd: workspaceDir, scrubHost: true })
			rawBodies.push(recorded.rawBody)
			rawHeaders.push(recorded.headers)
			captured.push(recorded.normalized)

			const stepIdx = countToolUsesInBody(recorded.normalized.body)
			const step = opts.steps ? resolveParityStep(stepIdx, workspaceDir) : undefined
			const frames =
				step === undefined
					? buildClaudeSseFrames({
							model: opts.model,
							blocks: [{ type: "text", text: "Done." }],
							stopReason: "end_turn",
							counter: round
						})
					: buildClaudeSseFrames({
							model: opts.model,
							blocks: [
								{
									type: "tool_use",
									id: `toolu_${String(stepIdx).padStart(2, "0")}`,
									name: step.name,
									input: step.input
								}
							],
							stopReason: "tool_use",
							counter: round
						})
			return Promise.resolve(sseResponseFromFrames(frames))
		}

		const adapter = createClaudeHarnessAdapter({ fetchImpl: mockFetch })
		const ctx: HarnessRunContext = {
			responseId: "resp_parity",
			conversationId: "550e8400-e29b-41d4-a716-446655440000",
			accountId: "acct_claude_1",
			credential: opts.credential,
			model: opts.model,
			thinking: opts.thinking,
			history: [
				{
					id: "item_1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: CLAUDE_PARITY_PROMPT }],
					created_at: 1_700_000_000_000
				}
			],
			virtualEnv,
			abortSignal: new AbortController().signal
		}

		let eventCount = 0
		for await (const event of adapter.streamResponse(ctx)) {
			if (event.type.length > 0) {
				eventCount += 1
			}
		}
		expect(eventCount).toBeGreaterThan(0)

		const finalFiles: Record<string, string> = {
			"a.txt": readFileSync(join(workspaceDir, "a.txt"), "utf8"),
			"c.txt": readFileSync(join(workspaceDir, "c.txt"), "utf8")
		}
		if (opts.steps) {
			finalFiles["b.txt"] = readFileSync(join(workspaceDir, "b.txt"), "utf8")
		}
		return { captured, rawBodies, rawHeaders, finalFiles }
	} finally {
		rmSync(workspaceDir, { recursive: true, force: true })
	}
}

function extractFixtureFacts(fixture: ClaudeParityFixture): Record<string, string> {
	const facts: Record<string, string> = {}
	for (const { model } of CLAUDE_PARITY_MODELS) {
		const entry = fixture.models[model]
		if (entry !== undefined) {
			Object.assign(facts, extractRequestFacts(entry.requests, { prompt: fixture.prompt, prefix: `${model}: ` }))
		}
	}
	return facts
}

async function runAllEmulatedModels(credential: HarnessRunContext["credential"]): Promise<{
	facts: Record<string, string>
	opusFinalFiles: Record<string, string>
}> {
	const facts: Record<string, string> = {}
	let opusFinalFiles: Record<string, string> = {}
	for (const { model, steps } of CLAUDE_PARITY_MODELS) {
		const res = await runScriptedEmulatedModel({ model, steps, credential })
		Object.assign(facts, extractRequestFacts(res.captured, { prompt: CLAUDE_PARITY_PROMPT, prefix: `${model}: ` }))
		if (model === "claude-opus-5-5") {
			opusFinalFiles = res.finalFiles
		}
	}
	return { facts, opusFinalFiles }
}

function verifySubscriptionWireBody(trimmedJson: string, expectedSessionId: string, expectedAccountUuid: string): void {
	const cchMatch = /cch=(?<hash>[0-9a-f]{5});/u.exec(trimmedJson)
	const cchHash = cchMatch?.groups?.hash
	expect(cchHash).toBeDefined()
	const withPlaceholder = trimmedJson.replace(`cch=${cchHash ?? ""};`, "cch=00000;")
	const expectedCch = (xxh64(Buffer.from(withPlaceholder, "utf8"), 0x4d_65_92_18_e3_2a_32_68n) & 0xf_ff_ffn)
		.toString(16)
		.padStart(5, "0")
	expect(cchHash).toBe(expectedCch)

	const parsed = WirePayloadSchema.parse(JSON.parse(trimmedJson))
	expect(parsed.system[0]?.text).toMatch(
		new RegExp(
			`^x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION.replaceAll(".", String.raw`\.`)}\\.[0-9a-f]{3}; cc_entrypoint=cli; cch=[0-9a-f]{5};$`,
			"u"
		)
	)
	expect(parsed.system[1]?.text).toBe(CLAUDE_IDENTITY)
	expect(parsed.system[1]?.cache_control).toEqual({ type: "ephemeral" })
	expect(JSON.parse(parsed.metadata.user_id)).toMatchObject({
		account_uuid: expectedAccountUuid,
		session_id: expectedSessionId
	})
}

describe("Claude upstream request parity", () => {
	it("matches upstream CLI requests across claude-opus-5-5 (13 rounds), claude-fable-5-2, claude-sonnet-5-5, and claude-haiku-5-5 within differences.json", async () => {
		const fixture = ClaudeParityFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)
		const allowedDifferences = DifferencesSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
		)

		const { facts: emulatedFacts, opusFinalFiles } = await runAllEmulatedModels({
			type: "api_key",
			apiKey: "sk-ant-parity-dummy"
		})
		expect(opusFinalFiles).toEqual({
			"a.txt": "bye\n",
			"c.txt": "y\n",
			"b.txt": "updated\n"
		})

		const upstreamFacts = extractFixtureFacts(fixture)
		const found = diffParityFacts(upstreamFacts, emulatedFacts)
		assertFactParity(found, allowedDifferences)
	})

	it("enforces multi-round Claude subscription OAuth wire invariants, small uncompressed payloads, and decoded-body parity", async () => {
		const fixture = ClaudeParityFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)
		const allowedDifferences = DifferencesSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
		)

		const { captured, rawBodies, rawHeaders } = await runScriptedEmulatedModel({
			model: "claude-opus-5-5",
			steps: true,
			credential: {
				type: "oauth",
				accessToken: "oauth-test-token",
				providerAccountId: "acct-uuid-1",
				expiresAt: Date.now() + 3_600_000
			}
		})

		expect(captured).toHaveLength(13)
		for (let roundIdx = 0; roundIdx < captured.length; roundIdx += 1) {
			const headers = rawHeaders[roundIdx]
			expect(headers?.authorization).toBe("Bearer oauth-test-token")
			expect(headers?.["anthropic-beta"]).toContain("oauth-2025-04-20")
			expect(headers?.["x-app"]).toBe("cli")
			expect(headers?.["content-encoding"]).toBe("gzip")

			const rawBody = rawBodies[roundIdx]
			if (!(rawBody instanceof Uint8Array)) {
				throw new TypeError(`Expected gzipped Uint8Array body on round ${roundIdx + 1}`)
			}
			const gunzipped = gunzipSync(rawBody).toString("utf8")
			expect(gunzipped).toMatch(/[ \t]+$/u)
			verifySubscriptionWireBody(gunzipped.trimEnd(), "550e8400-e29b-41d4-a716-446655440000", "acct-uuid-1")
		}

		// Verify decoded OAuth body matches upstream opus facts except for documented API-key diffs + OAuth auth/beta/billing-header/account_uuid
		const opusFixture = fixture.models["claude-opus-5-5"]
		expect(opusFixture).toBeDefined()
		const upstreamOpusFacts = extractRequestFacts(opusFixture?.requests ?? [], {
			prompt: fixture.prompt,
			prefix: "claude-opus-5-5: "
		})
		const emulatedOauthFacts = extractRequestFacts(captured, {
			prompt: CLAUDE_PARITY_PROMPT,
			prefix: "claude-opus-5-5: "
		})
		const oauthDiffs = diffParityFacts(upstreamOpusFacts, emulatedOauthFacts)
		const oauthDocumented: Record<string, { reason: string; upstream: string; emulated: string }> = {}
		for (const [key, entry] of Object.entries(allowedDifferences)) {
			if (key.startsWith("claude-opus-5-5: ")) {
				oauthDocumented[key] = entry
			}
		}
		oauthDocumented["claude-opus-5-5: header:anthropic-beta"] = {
			reason: "Subscription OAuth adds oauth-2025-04-20 to anthropic-beta.",
			upstream: upstreamOpusFacts["claude-opus-5-5: header:anthropic-beta"] ?? "",
			emulated: emulatedOauthFacts["claude-opus-5-5: header:anthropic-beta"] ?? ""
		}
		oauthDocumented["claude-opus-5-5: header:authorization"] = {
			reason: "Subscription OAuth authenticates with Bearer authorization instead of x-api-key.",
			upstream: "<absent>",
			emulated: "Bearer <token>"
		}
		oauthDocumented["claude-opus-5-5: header:x-api-key"] = {
			reason: "Subscription OAuth authenticates with Bearer authorization instead of x-api-key.",
			upstream: "<api-key>",
			emulated: "<absent>"
		}
		oauthDocumented["claude-opus-5-5: metadata.user_id.account_uuid"] = {
			reason: "Subscription OAuth includes providerAccountId in metadata.user_id.account_uuid.",
			upstream: '""',
			emulated: "present"
		}
		oauthDocumented["claude-opus-5-5: system:billing-header"] = {
			reason: "Subscription OAuth sends cc_entrypoint=cli with cch checksum rather than API-key sdk-cli without cch.",
			upstream: `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.<hash>; cc_entrypoint=sdk-cli;`,
			emulated: `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.<hash>; cc_entrypoint=cli; cch=<hash>;`
		}
		assertFactParity(oauthDiffs, oauthDocumented)

		// Also verify small (< 4096 byte) subscription requests stay uncompressed while keeping valid cch + identity
		const smallCapture: { body?: string | Uint8Array; headers: Record<string, string> } = { headers: {} }
		await streamClaudeMessage({
			auth: {
				mode: "subscription",
				endpoint: "https://api.anthropic.com/v1/messages?beta=true",
				headers: {
					authorization: "Bearer small-token",
					"anthropic-beta": "oauth-2025-04-20,claude-code-20250219"
				},
				accountUuid: "acct-small"
			},
			sessionId: "550e8400-e29b-41d4-a716-446655440000",
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "Small prompt" }],
			messages: [{ role: "user", content: [{ type: "text", text: "Hello small payload check" }] }],
			tools: [],
			fetchImpl: (input, init) => {
				const rec = captureFetchRequest(input, init, { round: 1 })
				smallCapture.body = rec.rawBody
				smallCapture.headers = rec.headers
				return Promise.resolve(
					sseResponseFromFrames(
						buildClaudeSseFrames({
							model: "claude-opus-5-5",
							blocks: [{ type: "text", text: "ok" }],
							stopReason: "end_turn",
							counter: 1
						})
					)
				)
			}
		})
		expect(smallCapture.headers["content-encoding"]).toBeUndefined()
		expect(typeof smallCapture.body).toBe("string")
		if (typeof smallCapture.body === "string") {
			verifySubscriptionWireBody(smallCapture.body, "550e8400-e29b-41d4-a716-446655440000", "acct-small")
		}
	})

	it("handles thinking/effort permutations and preserves Claude thinking signatures while omitting Codex reasoning", async () => {
		const noneRun = await runScriptedEmulatedModel({
			model: "claude-opus-5-5",
			steps: false,
			thinking: "none",
			credential: { type: "api_key", apiKey: "sk-test" }
		})
		expect(noneRun.captured[0]?.body.thinking).toBeUndefined()
		expect(noneRun.captured[0]?.body.output_config).toEqual({ effort: "medium" })

		for (const level of ["low", "high", "max"] as const) {
			const run = await runScriptedEmulatedModel({
				model: "claude-opus-5-5",
				steps: false,
				thinking: level,
				credential: { type: "api_key", apiKey: "sk-test" }
			})
			expect(run.captured[0]?.body.thinking).toEqual({ display: "omitted", type: "adaptive" })
			expect(run.captured[0]?.body.output_config).toEqual({ effort: level })
		}

		// Cross-provider thinking signature replay
		const captured: CapturedHttpRequest[] = []
		const adapter = createClaudeHarnessAdapter({
			fetchImpl: (input, init) => {
				captured.push(captureFetchRequest(input, init, { round: 1, cwd: "/workspace" }).normalized)
				return Promise.resolve(
					sseResponseFromFrames(
						buildClaudeSseFrames({
							model: "claude-opus-5-5",
							blocks: [{ type: "text", text: "Done." }],
							stopReason: "end_turn",
							counter: 1
						})
					)
				)
			}
		})
		const now = Date.now()
		const ctx: HarnessRunContext = {
			responseId: "resp_think",
			conversationId: "550e8400-e29b-41d4-a716-446655440000",
			accountId: "acct_1",
			credential: { type: "api_key", apiKey: "sk-test" },
			model: "claude-opus-5-5",
			history: [
				{
					id: "u1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "First" }],
					created_at: now
				},
				{
					id: "r_claude",
					type: "reasoning",
					summary: "Claude thought",
					signature: "sig_claude_abc",
					provider: { type: "claude", model: "claude-opus-5-5", account_id: "acct_1" },
					created_at: now
				},
				{
					id: "r_codex",
					type: "reasoning",
					summary: "Codex thought",
					provider: { type: "codex", model: "gpt-6.2-sol", account_id: "acct_2" },
					created_at: now
				},
				{
					id: "a1",
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Reply" }],
					provider: { type: "claude", model: "claude-opus-5-5", account_id: "acct_1" },
					created_at: now
				},
				{
					id: "u2",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "Follow up" }],
					created_at: now
				}
			],
			virtualEnv: {
				rootDir: "/workspace",
				exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 1 }),
				readFile: () => Promise.reject(new Error("ENOENT")),
				writeFile: () => Promise.resolve(),
				listFiles: () => Promise.resolve([])
			},
			abortSignal: new AbortController().signal
		}
		let thinkEvents = 0
		for await (const event of adapter.streamResponse(ctx)) {
			if (event.type.length > 0) {
				thinkEvents += 1
			}
		}
		expect(thinkEvents).toBeGreaterThan(0)
		const msgs = MessageListSchema.parse(captured[0]?.body.messages)
		const assistantMsg = msgs.find((item) => item.role === "assistant")
		expect(assistantMsg).toEqual({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Claude thought", signature: "sig_claude_abc" },
				{ type: "text", text: "Reply" }
			]
		})
	})

	it("batches parallel tool calls in one round with per-tool is_error rules and trailing cache_control", async () => {
		const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "cantos-claude-parallel-")))
		try {
			seedParityGitWorkspace(workspaceDir)
			const virtualEnv = createLocalGitVirtualEnv(workspaceDir)
			const captured: CapturedHttpRequest[] = []
			let round = 0
			const adapter = createClaudeHarnessAdapter({
				fetchImpl: (input, init) => {
					round += 1
					captured.push(
						captureFetchRequest(input, init, { round, cwd: workspaceDir, scrubHost: true }).normalized
					)
					const frames =
						round === 1
							? buildClaudeSseFrames({
									model: "claude-opus-5-5",
									blocks: [
										{
											type: "tool_use",
											id: "toolu_read",
											name: "Read",
											input: { file_path: join(workspaceDir, "a.txt") }
										},
										{
											type: "tool_use",
											id: "toolu_bash",
											name: "Bash",
											input: { command: "echo ok" }
										}
									],
									stopReason: "tool_use",
									counter: round
								})
							: buildClaudeSseFrames({
									model: "claude-opus-5-5",
									blocks: [{ type: "text", text: "Done." }],
									stopReason: "end_turn",
									counter: round
								})
					return Promise.resolve(sseResponseFromFrames(frames))
				}
			})
			const ctx: HarnessRunContext = {
				responseId: "resp_parallel",
				conversationId: "550e8400-e29b-41d4-a716-446655440000",
				accountId: "acct_1",
				credential: { type: "api_key", apiKey: "sk-test" },
				model: "claude-opus-5-5",
				history: [
					{
						id: "u1",
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Run both." }],
						created_at: 1_700_000_000_000
					}
				],
				virtualEnv,
				abortSignal: new AbortController().signal
			}
			let parallelEvents = 0
			for await (const event of adapter.streamResponse(ctx)) {
				if (event.type.length > 0) {
					parallelEvents += 1
				}
			}
			expect(parallelEvents).toBeGreaterThan(0)
			expect(captured).toHaveLength(2)
			const round2Messages = MessageListSchema.parse(captured[1]?.body.messages)
			const lastMsg = round2Messages.at(-1)
			expect(lastMsg).toEqual({
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "toolu_read", content: "1\thello\n2\t" },
					{
						type: "tool_result",
						tool_use_id: "toolu_bash",
						content: "ok",
						is_error: false,
						cache_control: { type: "ephemeral" }
					}
				]
			})
		} finally {
			rmSync(workspaceDir, { recursive: true, force: true })
		}
	})

	it("keeps CLAUDE_CODE_VERSION, mise.toml, prompts/upstream.json, SHA-256 artifacts, and upstream/requests.json pinned together", () => {
		const miseVersion = readMiseToolVersion(join(PKG_ROOT, "mise.toml"), "claude")
		const manifest = UpstreamManifestSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		const fixture = ClaudeParityFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)

		expect(CLAUDE_CODE_VERSION).toBe(miseVersion)
		expect(manifest.version).toBe(miseVersion)
		expect(fixture.cliVersion).toContain(miseVersion)
		for (const artifact of manifest.artifacts) {
			const digest = createHash("sha256")
				.update(readFileSync(join(PKG_ROOT, artifact.path)))
				.digest("hex")
			expect(digest).toBe(artifact.sha256)
		}
	})

	it.skipIf(!LIVE_UPSTREAM)(
		"matches live pinned claude CLI capture (0 fixture diffs, full live-vs-emulated parity, and live artifact verification)",
		async () => {
			const { captureClaudeUpstreamRequests } = await import("../../../scripts/upstream/capture-claude.ts")
			const { verifyClaudeUpstreamArtifacts } =
				await import("../../../scripts/upstream/verify-claude-upstream.ts")

			const fixture = ClaudeParityFixtureSchema.parse(
				JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
			)
			const allowedDifferences = DifferencesSchema.parse(
				JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
			)

			const live = await captureClaudeUpstreamRequests()
			expect(live.cliVersion).toBe(fixture.cliVersion)

			const fixtureFacts = extractFixtureFacts(fixture)
			const liveFacts = extractFixtureFacts(live)
			const liveVsFixture = diffParityFacts(fixtureFacts, liveFacts)
			expect(liveVsFixture).toEqual({})

			const { facts: emulatedFacts } = await runAllEmulatedModels({
				type: "api_key",
				apiKey: "sk-ant-parity-dummy"
			})
			const liveVsEmulated = diffParityFacts(liveFacts, emulatedFacts)
			assertFactParity(liveVsEmulated, allowedDifferences)

			const verified = await verifyClaudeUpstreamArtifacts({ write: false })
			expect(verified.version).toBe(CLAUDE_CODE_VERSION)
			expect(verified.systemBlocksVerified).toBe(2)
			expect(verified.modelSystemsVerified).toBe(3)
			expect(verified.toolsVerified).toBeGreaterThanOrEqual(4)
		},
		120_000
	)
})
