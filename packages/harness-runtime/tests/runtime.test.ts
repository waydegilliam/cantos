import { BackgroundTaskRegistry } from "#/background-tasks.ts"
import { compressGzip, compressZstd, fetchWithRetry, HarnessHttpError, parseRetryAfterMs } from "#/http.ts"
import { generatePkce, startLoopbackCallbackServer } from "#/oauth.ts"
import {
	addResponseUsage,
	emitToolCallExecution,
	formatResponseErrorEvent,
	makeAssistantMessageItem,
	makeReasoningItem,
	parseJsonRecord
} from "#/responses.ts"
import { parseSseStream, type SseEvent } from "#/sse.ts"
import { describe, expect, it } from "vitest"

import type { HarnessToolEnvironment, ResponseStreamEvent, ResponseUsage } from "@cantos/core"

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array<ArrayBuffer>> {
	const encoder = new TextEncoder()
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk))
			}
			controller.close()
		}
	})
}

describe("parseSseStream", () => {
	it("parses chunked SSE frames with multi-line data and comments", async () => {
		const body = streamFromChunks([
			': keepalive\n\nevent: message_start\ndata: {"a":1}\n',
			"\ndata: line1\ndata: line2\nid: 42\n\n"
		])
		const events = []
		for await (const event of parseSseStream(body)) {
			events.push(event)
		}
		expect(events).toEqual([
			{ event: "message_start", data: '{"a":1}', id: undefined },
			{ event: undefined, data: "line1\nline2", id: "42" }
		])
	})

	it("unblocks idle reads on abort without yielding truncated trailing frames", async () => {
		const encoder = new TextEncoder()
		const controller = new AbortController()
		const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(streamController) {
				streamController.enqueue(encoder.encode('data: {"ok":true}\n\ndata: {"truncated":'))
			}
		})

		const events: SseEvent[] = []
		const consume = (async () => {
			for await (const event of parseSseStream(stream, controller.signal)) {
				events.push(event)
				controller.abort()
			}
		})()

		await consume
		expect(events).toEqual([{ event: undefined, data: '{"ok":true}', id: undefined }])
	})
})

describe("fetchWithRetry & compression", () => {
	it("retries 429 responses using standard Retry-After or getRetryAfterMs and compresses gzip/zstd", async () => {
		let calls = 0
		const mockFetch: typeof fetch = () => {
			calls += 1
			if (calls === 1) {
				return Promise.resolve(new Response("rate limited", { status: 429, headers: { "retry-after": "0" } }))
			}
			return Promise.resolve(new Response("ok", { status: 200 }))
		}
		const response = await fetchWithRetry({
			url: "https://example.test/v1",
			body: "hello",
			fetchImpl: mockFetch,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(calls).toBe(2)
		expect(await response.text()).toBe("ok")
		expect(compressGzip("hello world").byteLength).toBeGreaterThan(0)
		expect(compressZstd("hello world").byteLength).toBeGreaterThan(0)
	})

	it("retries transient network errors and honors custom shouldRetry/getRetryAfterMs hooks", async () => {
		let networkCalls = 0
		const flakyFetch: typeof fetch = () => {
			networkCalls += 1
			if (networkCalls === 1) {
				return Promise.reject(new TypeError("fetch failed"))
			}
			return Promise.resolve(new Response("recovered", { status: 200 }))
		}
		const ok = await fetchWithRetry({
			url: "https://example.test/v1",
			fetchImpl: flakyFetch,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(networkCalls).toBe(2)
		expect(await ok.text()).toBe("recovered")

		let optOutCalls = 0
		const optOutFetch: typeof fetch = () => {
			optOutCalls += 1
			return Promise.resolve(new Response("no retry", { status: 503, headers: { "x-should-retry": "false" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: optOutFetch,
				shouldRetry: (res) => (res.headers.get("x-should-retry") === "false" ? false : undefined),
				retry: { maxRetries: 3, initialDelayMs: 1 }
			})
		).rejects.toBeInstanceOf(HarnessHttpError)
		expect(optOutCalls).toBe(1)

		let customDelayCalls = 0
		const customDelayFetch: typeof fetch = () => {
			customDelayCalls += 1
			return Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after-ms": "500" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: customDelayFetch,
				getRetryAfterMs: (headers) => Number(headers.get("retry-after-ms")),
				retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 100 }
			})
		).rejects.toMatchObject({ status: 429, retryAfterMs: 500 })
		expect(customDelayCalls).toBe(1)
	})

	it("fails fast when Retry-After exceeds maxDelayMs", async () => {
		let calls = 0
		const longRetryFetch: typeof fetch = () => {
			calls += 1
			return Promise.resolve(new Response("quota exhausted", { status: 429, headers: { "retry-after": "3600" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: longRetryFetch,
				retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 100 }
			})
		).rejects.toMatchObject({ status: 429, retryAfterMs: 3_600_000 })
		expect(calls).toBe(1)
	})

	it("parses Retry-After seconds and HTTP-dates while ignoring blank headers", () => {
		expect(parseRetryAfterMs(new Headers())).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "" }))).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "   " }))).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "2.5" }))).toBe(2500)
		const future = new Date(Date.now() + 10_000).toUTCString()
		const parsed = parseRetryAfterMs(new Headers({ "retry-after": future }))
		expect(parsed).toBeGreaterThan(0)
		expect(parsed).toBeLessThanOrEqual(10_500)
	})

	it("cancels retried response bodies, ignores non-finite custom delays, and aborts cleanly during backoff", async () => {
		let canceled = false
		let calls = 0
		const retryFetch: typeof fetch = () => {
			calls += 1
			if (calls === 1) {
				const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
					cancel() {
						canceled = true
					}
				})
				return Promise.resolve(new Response(stream, { status: 503, headers: { "retry-after": "0" } }))
			}
			return Promise.resolve(new Response("ok", { status: 200 }))
		}
		const ok = await fetchWithRetry({
			url: "https://example.test/v1",
			body: compressGzip("payload"),
			fetchImpl: retryFetch,
			getRetryAfterMs: () => Number.NaN,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(calls).toBe(2)
		expect(canceled).toBe(true)
		expect(await ok.text()).toBe("ok")

		const abortDuringBackoff = new AbortController()
		const pending = fetchWithRetry({
			url: "https://example.test/v1",
			signal: abortDuringBackoff.signal,
			fetchImpl: () => Promise.resolve(new Response("busy", { status: 503 })),
			retry: { maxRetries: 3, initialDelayMs: 60_000, maxDelayMs: 60_000 }
		})
		setTimeout(() => abortDuringBackoff.abort(new Error("cancelled")), 10)
		await expect(pending).rejects.toMatchObject({ name: "AbortError" })

		const abortOnResponse = new AbortController()
		const abortedRes = fetchWithRetry({
			url: "https://example.test/v1",
			signal: abortOnResponse.signal,
			fetchImpl: () => {
				abortOnResponse.abort(new Error("stopped"))
				return Promise.resolve(new Response("busy", { status: 503 }))
			},
			retry: { maxRetries: 3, initialDelayMs: 1 }
		})
		await expect(abortedRes).rejects.toThrow("stopped")
	})
})

describe("OAuth PKCE & BackgroundTaskRegistry", () => {
	it("generates S256 PKCE pairs, accepts loopback callbacks, and unblocks waitForCallback on close", async () => {
		const pkce = generatePkce()
		expect(pkce.verifier.length).toBeGreaterThan(20)

		const handle = await startLoopbackCallbackServer("/auth/callback", [0])
		const pending = handle.waitForCallback(5000)
		const notFound = await fetch(`http://127.0.0.1:${handle.port}/favicon.ico`)
		expect(notFound.status).toBe(404)
		expect(notFound.headers.get("connection")).toBe("close")
		const res = await fetch(`${handle.redirectUri}?code=abc123&state=xyz`)
		expect(res.status).toBe(200)
		const result = await pending
		expect(result.code).toBe("abc123")
		expect(result.state).toBe("xyz")

		const cancelled = await startLoopbackCallbackServer("/auth/callback", [0])
		const waiting = cancelled.waitForCallback(60_000)
		await cancelled.close()
		await expect(waiting).rejects.toThrow(/closed/u)

		const timedOut = await startLoopbackCallbackServer("/auth/callback")
		await expect(timedOut.waitForCallback(15)).rejects.toThrow(/Timed out/u)
	})

	it("backgrounds slow commands after yieldAfterMs and tracks completion", async () => {
		const registry = new BackgroundTaskRegistry()
		const env: HarnessToolEnvironment = {
			rootDir: "/tmp",
			async exec(command) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 40)
				})
				return { stdout: `ran:${command}`, stderr: "", exitCode: 0 }
			},
			readFile: () => Promise.resolve(""),
			writeFile: () => Promise.resolve(),
			listFiles: () => Promise.resolve([])
		}

		const fast = await registry.runWithYield(env, "fast-cmd", { yieldAfterMs: 500 })
		expect(fast).toMatchObject({ completed: true, result: { stdout: "ran:fast-cmd", stderr: "", exitCode: 0 } })

		const started = await registry.runWithYield(env, "slow-cmd", { yieldAfterMs: 5 })
		expect(started.completed).toBe(false)
		expect(registry.get(started.taskId)?.status).toBe("running")

		await new Promise<void>((resolve) => {
			setTimeout(resolve, 60)
		})
		expect(registry.get(started.taskId)).toMatchObject({
			status: "completed",
			stdout: "ran:slow-cmd",
			exitCode: 0
		})
	})

	it("escapes HTML in OAuth error callbacks, handles early errors, and supports forceBackground", async () => {
		const handle = await startLoopbackCallbackServer("/auth/callback", [0])
		const errRes = await fetch(
			`${handle.redirectUri}?error=access_denied&error_description=%3Cscript%3Exss%3C/script%3E`
		)
		expect(errRes.status).toBe(400)
		const html = await errRes.text()
		expect(html).not.toContain("<script>")
		expect(html).toContain("&lt;script&gt;xss&lt;/script&gt;")
		await expect(handle.waitForCallback(1000)).rejects.toThrow(/OAuth login rejected/u)

		const registry = new BackgroundTaskRegistry()
		const env: HarnessToolEnvironment = {
			rootDir: "/tmp",
			async exec() {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 30)
				})
				return { stdout: "done", stderr: "", exitCode: 0 }
			},
			readFile: () => Promise.resolve(""),
			writeFile: () => Promise.resolve(),
			listFiles: () => Promise.resolve([])
		}
		const started = await registry.runWithYield(env, "bg-cmd", { forceBackground: true })
		expect(started.completed).toBe(false)
		expect(registry.get(started.taskId)?.status).toBe("running")
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50)
		})
		expect(registry.get(started.taskId)).toMatchObject({ status: "completed", stdout: "done", exitCode: 0 })

		const finished = await registry.runWithYield(env, "quick")
		expect(registry.get(finished.taskId)?.status).toBe("completed")
	})
})

describe("shared response helpers", () => {
	it("accumulates usage, parses JSON records, formats errors, and emits tool call lifecycle events", async () => {
		const usage: ResponseUsage = {}
		addResponseUsage(usage, { input_tokens: 10, output_tokens: 5, cached_tokens: 2 })
		addResponseUsage(usage, { input_tokens: 4, output_tokens: 3 })
		expect(usage).toEqual({ input_tokens: 14, output_tokens: 8, cached_tokens: 2 })

		expect(parseJsonRecord('{"key":1}')).toEqual({ key: 1 })
		expect(parseJsonRecord("[1,2]")).toBeUndefined()
		expect(parseJsonRecord("")).toBeUndefined()
		expect(parseJsonRecord("{bad")).toBeUndefined()

		const provider = { type: "claude" as const, model: "claude-opus-5-5" as const, account_id: "acct_1" }
		expect(makeAssistantMessageItem("m1", "hi", provider)).toMatchObject({
			id: "m1",
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "hi" }],
			provider
		})
		expect(makeReasoningItem("r1", "thought", { provider, signature: "sig_1" })).toMatchObject({
			id: "r1",
			type: "reasoning",
			summary: "thought",
			signature: "sig_1"
		})

		const events: ResponseStreamEvent[] = []
		const gen = emitToolCallExecution({ callId: "c1", name: "Bash", arguments: "{}" }, provider, () =>
			Promise.resolve({ output: "ok", isError: false })
		)
		let step = await gen.next()
		while (step.done !== true) {
			events.push(step.value)
			step = await gen.next()
		}
		expect(step.value).toEqual({ output: "ok", isError: false })
		expect(events.map((ev) => ev.type)).toEqual([
			"response.output_item.added",
			"response.output_item.done",
			"response.output_item.added",
			"response.output_item.done"
		])

		const ac = new AbortController()
		const run = { responseId: "resp_1", abortSignal: ac.signal }
		expect(formatResponseErrorEvent(run, usage, new Error("boom"))).toEqual({
			type: "response.completed",
			response_id: "resp_1",
			status: "failed",
			usage,
			error: "boom"
		})
		ac.abort()
		expect(formatResponseErrorEvent(run, usage, new Error("boom"))).toEqual({
			type: "response.completed",
			response_id: "resp_1",
			status: "cancelled",
			usage
		})
	})
})
