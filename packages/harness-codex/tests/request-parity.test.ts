import { createCodexHarnessAdapter } from "#/adapter.ts"
import { TURN_STATE_HEADER } from "#/client/responses-stream.ts"
import { CODEX_CLI_VERSION } from "#/client/responses.ts"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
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
	harness: z.literal("codex"),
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

const DecodedCodexBodySchema = z.object({
	model: z.string(),
	prompt_cache_key: z.string(),
	include: z.array(z.string()),
	tools: z.array(
		z.object({
			type: z.string(),
			name: z.string(),
			format: z.object({ syntax: z.string() }).optional()
		})
	)
})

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

async function runScriptedCodexTurn(opts: {
	credential: HarnessRunContext["credential"]
	compressBody?: boolean
}): Promise<{
	captured: CapturedHttpRequest[]
	rawUrls: string[]
	rawBodies: (string | Uint8Array | undefined)[]
	rawHeaders: Record<string, string>[]
}> {
	const cwd = "/repo"
	const files = new Map<string, string>([[`${cwd}/app.ts`, "export const x = 1\n"]])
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
	const rawUrls: string[] = []
	const rawBodies: (string | Uint8Array | undefined)[] = []
	const rawHeaders: Record<string, string>[] = []
	let round = 0

	const mockFetch: typeof fetch = (input, init) => {
		round += 1
		const recorded = captureFetchRequest(input, init, { round, cwd })
		rawUrls.push(recorded.url)
		rawBodies.push(recorded.rawBody)
		rawHeaders.push(recorded.headers)
		captured.push(recorded.normalized)

		if (round === 1) {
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
						{ type: "response.created", response: { id: "resp_conformance_1" } },
						{
							type: "response.output_item.done",
							item: {
								type: "custom_tool_call",
								call_id: "call_conformance_1",
								name: "apply_patch",
								input: patch
							}
						},
						{
							type: "response.completed",
							response: { id: "resp_conformance_1", usage: { input_tokens: 80, output_tokens: 20 } }
						}
					],
					{ [TURN_STATE_HEADER]: "ts_conformance_1" }
				)
			)
		}

		return Promise.resolve(
			sseResponse([
				{ type: "response.created", response: { id: "resp_conformance_2" } },
				{ type: "response.output_text.delta", delta: "Patched app.ts." },
				{
					type: "response.completed",
					response: { id: "resp_conformance_2", usage: { input_tokens: 110, output_tokens: 8 } }
				}
			])
		)
	}

	const adapter = createCodexHarnessAdapter({
		fetchImpl: mockFetch,
		compressBody: opts.compressBody
	})
	const ctx: HarnessRunContext = {
		responseId: "resp_codex_parity",
		conversationId: "550e8400-e29b-41d4-a716-446655440000",
		accountId: "acct_codex_1",
		credential: opts.credential,
		model: "gpt-6.2-sol",
		history: [
			{
				id: "item_1",
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "Change x to 2 in app.ts" }],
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

	expect(files.get(`${cwd}/app.ts`)).toBe("export const x = 2\n")
	return { captured, rawUrls, rawBodies, rawHeaders }
}

describe("Codex upstream request parity", () => {
	it("matches upstream CLI requests within documented differences.json", async () => {
		const fixture = UpstreamRequestFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)
		const allowedDifferences = DifferencesSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
		)

		const { captured } = await runScriptedCodexTurn({
			credential: { type: "api_key", apiKey: "sk-parity-dummy" }
		})

		const diffs = diffCapturedRequests(fixture.requests, captured)
		assertRequestParity(diffs, allowedDifferences)
	})

	it("enforces ChatGPT OAuth & zstd wire invariants (endpoint, account header, turn-state, Lark grammar)", async () => {
		const { rawUrls, rawBodies, rawHeaders } = await runScriptedCodexTurn({
			credential: {
				type: "oauth",
				accessToken: "chatgpt-oauth-token",
				providerAccountId: "chatgpt-acct-42",
				expiresAt: Date.now() + 3_600_000
			},
			compressBody: true
		})

		expect(rawUrls[0]).toBe("https://chatgpt.com/backend-api/codex/responses")
		expect(rawHeaders[0]?.authorization).toBe("Bearer chatgpt-oauth-token")
		expect(rawHeaders[0]?.["ChatGPT-Account-ID"]).toBe("chatgpt-acct-42")
		expect(rawHeaders[0]?.["content-encoding"]).toBe("zstd")
		expect(rawHeaders[0]?.[TURN_STATE_HEADER]).toBeUndefined()
		expect(rawHeaders[1]?.[TURN_STATE_HEADER]).toBe("ts_conformance_1")

		const [rawFirst] = rawBodies
		if (!(rawFirst instanceof Uint8Array)) {
			throw new TypeError("Expected zstd Uint8Array body")
		}
		const decoded = DecodedCodexBodySchema.parse(JSON.parse(zstdDecompressSync(rawFirst).toString("utf8")))
		expect(decoded.model).toBe("gpt-6.2-sol")
		expect(decoded.prompt_cache_key).toBe("550e8400-e29b-41d4-a716-446655440000")
		expect(decoded.include).toEqual(["reasoning.encrypted_content"])
		const applyPatch = decoded.tools.find((tool) => tool.name === "apply_patch")
		expect(applyPatch?.type).toBe("custom")
		expect(applyPatch?.format?.syntax).toBe("lark")
	})

	it("keeps CODEX_CLI_VERSION, mise.toml, and upstream/requests.json pinned to the same version", () => {
		const miseVersion = readMiseToolVersion(join(PKG_ROOT, "mise.toml"), "codex")
		const fixture = UpstreamRequestFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
		)

		expect(CODEX_CLI_VERSION).toBe(miseVersion)
		expect(fixture.cliVersion).toContain(miseVersion)
	})

	it.skipIf(!LIVE_UPSTREAM)(
		"matches live installed codex CLI capture against upstream/requests.json",
		async () => {
			const { captureCodexUpstreamRequests } = await import("../../../scripts/upstream/capture-codex.ts")
			const fixture = UpstreamRequestFixtureSchema.parse(
				JSON.parse(readFileSync(join(PKG_ROOT, "upstream/requests.json"), "utf8"))
			)
			const live = await captureCodexUpstreamRequests()
			expect(live.cliVersion).toBe(fixture.cliVersion)
			expect(live.requests.length).toBe(fixture.requests.length)
			expect(live.requests[0]?.path).toBe(fixture.requests[0]?.path)
			expect(live.requests[0]?.headers.version).toBe(fixture.requests[0]?.headers.version)
		},
		30_000
	)
})
