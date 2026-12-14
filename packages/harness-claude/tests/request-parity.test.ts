import { createClaudeHarnessAdapter } from "#/adapter.ts"
import { CLAUDE_CODE_VERSION, CLAUDE_IDENTITY } from "#/client/subscription-wire.ts"
import { xxh64 } from "#/client/xxh64.ts"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { z } from "zod"

import type { HarnessRunContext, HarnessToolEnvironment } from "@cantos/core"

import {
	assertRequestParity,
	type CapturedHttpRequest,
	captureFetchRequest,
	diffCapturedRequests,
	readMiseToolVersion
} from "../../../scripts/upstream/index.ts"

const PKG_ROOT = dirname(import.meta.dirname)
const LIVE_UPSTREAM = process.env.CANTOS_LIVE_UPSTREAM === "1"

const UpstreamRequestFixtureSchema = z.object({
	harness: z.literal("claude"),
	cliVersion: z.string(),
	model: z.string(),
	prompt: z.string(),
	requests: z.array(
		z.object({
			round: z.number(),
			method: z.string(),
			path: z.string(),
			headers: z.record(z.string(), z.string()),
			body: z.record(z.string(), z.unknown())
		})
	)
})

const DifferencesSchema = z.record(z.string(), z.string())
const UpstreamManifestSchema = z.object({ version: z.string() })

const WirePayloadSchema = z.object({
	system: z.array(z.object({ type: z.string(), text: z.string() })),
	metadata: z.object({ user_id: z.string() })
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

async function runScriptedClaudeTurn(opts: { credential: HarnessRunContext["credential"] }): Promise<{
	captured: CapturedHttpRequest[]
	rawBodies: (string | Uint8Array | undefined)[]
	rawHeaders: Record<string, string>[]
}> {
	const cwd = "/workspace"
	const files = new Map<string, string>([[`${cwd}/hello.txt`, "hello world\n"]])
	const virtualEnv: HarnessToolEnvironment = {
		rootDir: cwd,
		exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
		readFile: (path) => Promise.resolve(files.get(path) ?? ""),
		writeFile: (path, content) => {
			files.set(path, content)
			return Promise.resolve()
		},
		listFiles: () => Promise.resolve([...files.keys()])
	}

	const captured: CapturedHttpRequest[] = []
	const rawBodies: (string | Uint8Array | undefined)[] = []
	const rawHeaders: Record<string, string>[] = []
	let round = 0

	const mockFetch: typeof fetch = (input, init) => {
		round += 1
		const recorded = captureFetchRequest(input, init, { round, cwd })
		rawBodies.push(recorded.rawBody)
		rawHeaders.push(recorded.headers)
		captured.push(recorded.normalized)

		if (round === 1) {
			return Promise.resolve(
				sseResponse([
					{
						event: "message_start",
						data: { type: "message_start", message: { usage: { input_tokens: 100 } } }
					},
					{
						event: "content_block_start",
						data: {
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "toolu_conformance_1", name: "Edit" }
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
									file_path: `${cwd}/hello.txt`,
									old_string: "world",
									new_string: "cantos"
								})
							}
						}
					},
					{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
					{
						event: "message_delta",
						data: { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 25 } }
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
					data: { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } }
				},
				{ event: "message_stop", data: { type: "message_stop" } }
			])
		)
	}

	const adapter = createClaudeHarnessAdapter({ fetchImpl: mockFetch })
	const ctx: HarnessRunContext = {
		responseId: "resp_parity",
		conversationId: "550e8400-e29b-41d4-a716-446655440000",
		accountId: "acct_claude_1",
		credential: opts.credential,
		model: "claude-opus-5-5",
		history: [
			{
				id: "item_1",
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "Change world to cantos in hello.txt" }],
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

	expect(files.get(`${cwd}/hello.txt`)).toBe("hello cantos\n")
	return { captured, rawBodies, rawHeaders }
}

describe("Claude upstream request parity", () => {
	it("matches upstream CLI requests within documented differences.json", async () => {
		const fixture = UpstreamRequestFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)
		const allowedDifferences = DifferencesSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
		)

		const { captured } = await runScriptedClaudeTurn({
			credential: { type: "api_key", apiKey: "sk-ant-parity-dummy" }
		})

		const diffs = diffCapturedRequests(fixture.requests, captured)
		assertRequestParity(diffs, allowedDifferences)
	})

	it("enforces Claude subscription wire invariants (billing header, cch checksum, gzip padding, oauth beta)", async () => {
		const { rawBodies, rawHeaders } = await runScriptedClaudeTurn({
			credential: {
				type: "oauth",
				accessToken: "oauth-test-token",
				providerAccountId: "acct-uuid-1",
				expiresAt: Date.now() + 3_600_000
			}
		})

		expect(rawHeaders[0]?.authorization).toBe("Bearer oauth-test-token")
		expect(rawHeaders[0]?.["anthropic-beta"]).toContain("oauth-2025-04-20")
		expect(rawHeaders[0]?.["x-app"]).toBe("cli")
		expect(rawHeaders[0]?.["content-encoding"]).toBe("gzip")

		const [rawFirst] = rawBodies
		if (!(rawFirst instanceof Uint8Array)) {
			throw new TypeError("Expected gzipped Uint8Array body")
		}
		const gunzipped = gunzipSync(rawFirst).toString("utf8")
		// Trailing ASCII whitespace padding from padForGzip
		expect(gunzipped).toMatch(/[ \t]+$/u)

		const trimmed = gunzipped.trimEnd()
		const cchMatch = /cch=(?<hash>[0-9a-f]{5});/u.exec(trimmed)
		const cchHash = cchMatch?.groups?.hash
		expect(cchHash).toBeDefined()
		const withPlaceholder = trimmed.replace(`cch=${cchHash ?? ""};`, "cch=00000;")
		const expectedCch = (xxh64(Buffer.from(withPlaceholder, "utf8"), 0x4d_65_92_18_e3_2a_32_68n) & 0xf_ff_ffn)
			.toString(16)
			.padStart(5, "0")
		expect(cchHash).toBe(expectedCch)

		const parsed = WirePayloadSchema.parse(JSON.parse(trimmed))
		expect(parsed.system[0]?.text).toContain(`x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.`)
		expect(parsed.system[1]?.text).toBe(CLAUDE_IDENTITY)
		expect(JSON.parse(parsed.metadata.user_id)).toMatchObject({
			account_uuid: "acct-uuid-1",
			session_id: "550e8400-e29b-41d4-a716-446655440000"
		})
	})

	it("keeps CLAUDE_CODE_VERSION, mise.toml, prompts/upstream.json, and upstream/requests.json pinned to the same version", () => {
		const miseVersion = readMiseToolVersion(join(PKG_ROOT, "mise.toml"), "claude")
		const manifest = UpstreamManifestSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "prompts/upstream.json"), "utf8"))
		)
		const fixture = UpstreamRequestFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)

		expect(CLAUDE_CODE_VERSION).toBe(miseVersion)
		expect(manifest.version).toBe(miseVersion)
		expect(fixture.cliVersion).toContain(miseVersion)
	})

	it.skipIf(!LIVE_UPSTREAM)(
		"matches live installed claude CLI capture against upstream/requests.json",
		async () => {
			const { captureClaudeUpstreamRequests } = await import("../../../scripts/upstream/capture-claude.ts")
			const fixture = UpstreamRequestFixtureSchema.parse(
				JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
			)
			const live = await captureClaudeUpstreamRequests()
			expect(live.cliVersion).toBe(fixture.cliVersion)
			expect(live.requests.length).toBe(fixture.requests.length)
			expect(live.requests[0]?.path).toBe(fixture.requests[0]?.path)
			expect(live.requests[0]?.headers["anthropic-beta"]).toBe(fixture.requests[0]?.headers["anthropic-beta"])
		},
		30_000
	)
})
