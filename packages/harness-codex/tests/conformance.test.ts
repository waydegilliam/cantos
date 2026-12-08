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
	assertConformance,
	type CapturedHttpRequest,
	decodeJsonRequestBody,
	diffCapturedRequests,
	normalizeCapturedRequest,
	readMiseToolVersion
} from "@cantos/harness-runtime"

const PKG_ROOT = dirname(import.meta.dirname)
const LIVE_UPSTREAM = process.env.CANTOS_LIVE_UPSTREAM === "1"

const GoldenFixtureSchema = z.object({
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

function extractRawBody(body: RequestInit["body"]): string | Uint8Array | undefined {
	if (typeof body === "string" || body instanceof Uint8Array) {
		return body
	}
	return undefined
}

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

function headersToRecord(raw: RequestInit["headers"]): Record<string, string> {
	const out: Record<string, string> = {}
	if (raw === undefined) {
		return out
	}
	if (raw instanceof Headers) {
		for (const [key, value] of raw.entries()) {
			out[key] = value
		}
		return out
	}
	if (Array.isArray(raw)) {
		for (const [key, value] of raw) {
			out[key] = value
		}
		return out
	}
	for (const [key, value] of Object.entries(raw)) {
		if (value !== undefined) {
			out[key] = value
		}
	}
	return out
}

function resolveFetchUrlString(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === "string") {
		return input
	}
	if (input instanceof URL) {
		return input.toString()
	}
	return input.url
}

async function runScriptedCodexTurn(opts: {
	credential: HarnessRunContext["credential"]
	compressBody?: boolean
	cwd?: string
}): Promise<{
	captured: CapturedHttpRequest[]
	rawUrls: string[]
	rawBodies: (string | Uint8Array | null | undefined)[]
	rawHeaders: Record<string, string>[]
}> {
	const cwd = opts.cwd ?? "/repo"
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
	const rawBodies: (string | Uint8Array | null | undefined)[] = []
	const rawHeaders: Record<string, string>[] = []
	let round = 0

	const mockFetch: typeof fetch = (input, init) => {
		round += 1
		const urlStr = resolveFetchUrlString(input)
		const url = new URL(urlStr)
		const headers = headersToRecord(init?.headers)
		const rawBody = extractRawBody(init?.body)
		rawUrls.push(urlStr)
		rawBodies.push(rawBody)
		rawHeaders.push(headers)

		const body = decodeJsonRequestBody(rawBody, headers["content-encoding"])
		captured.push(
			normalizeCapturedRequest(
				{
					round,
					method: init?.method ?? "POST",
					path: `${url.pathname}${url.search}`,
					headers,
					body
				},
				{ cwd }
			)
		)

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
		responseId: "resp_codex_conformance",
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

describe("Codex upstream request conformance", () => {
	it("matches golden upstream CLI requests within documented differences.json", async () => {
		const golden = GoldenFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/golden-requests.json"), "utf8"))
		)
		const allowedDifferences = DifferencesSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/differences.json"), "utf8"))
		)

		const { captured } = await runScriptedCodexTurn({
			credential: { type: "api_key", apiKey: "sk-conformance-dummy" }
		})

		const diffs = diffCapturedRequests(golden.requests, captured)
		assertConformance(diffs, allowedDifferences)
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

	it("keeps CODEX_CLI_VERSION, mise.toml, and golden-requests.json pinned to the same version", () => {
		const miseVersion = readMiseToolVersion(join(PKG_ROOT, "mise.toml"), "codex")
		const golden = GoldenFixtureSchema.parse(
			JSON.parse(readFileSync(join(PKG_ROOT, "upstream/golden-requests.json"), "utf8"))
		)

		expect(CODEX_CLI_VERSION).toBe(miseVersion)
		expect(golden.cliVersion).toContain(miseVersion)
	})

	it.skipIf(!LIVE_UPSTREAM)(
		"matches live installed codex CLI capture against golden-requests.json",
		async () => {
			const { captureCodexUpstreamRequests } = await import("../scripts/capture-upstream.ts")
			const golden = GoldenFixtureSchema.parse(
				JSON.parse(readFileSync(join(PKG_ROOT, "upstream/golden-requests.json"), "utf8"))
			)
			const live = await captureCodexUpstreamRequests()
			expect(live.cliVersion).toBe(golden.cliVersion)
			expect(live.requests.length).toBe(golden.requests.length)
			expect(live.requests[0]?.path).toBe(golden.requests[0]?.path)
			expect(live.requests[0]?.headers.version).toBe(golden.requests[0]?.headers.version)
		},
		30_000
	)
})
