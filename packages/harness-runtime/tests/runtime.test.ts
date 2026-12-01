import {
	BackgroundTaskRegistry,
	compressGzip,
	compressZstd,
	fetchWithRetry,
	generatePkce,
	parseSseStream,
	SingleFlight,
	startLoopbackCallbackServer
} from "#/index.ts"
import { describe, expect, it } from "vitest"

import type { VirtualToolEnvironment } from "@cantos/core"

function streamFromChunks(chunks: readonly string[]): ReadableStream<Uint8Array> {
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
})

describe("fetchWithRetry & compression", () => {
	it("retries 429 responses and compresses gzip/zstd", async () => {
		let calls = 0
		const mockFetch: typeof fetch = () => {
			calls += 1
			if (calls === 1) {
				return Promise.resolve(
					new Response("rate limited", { status: 429, headers: { "retry-after-ms": "1" } })
				)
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
})

describe("OAuth PKCE, SingleFlight & BackgroundTaskRegistry", () => {
	it("generates S256 PKCE pairs, deduplicates refreshes, and accepts loopback callbacks", async () => {
		const pkce = generatePkce()
		expect(pkce.verifier.length).toBeGreaterThan(20)

		const flight = new SingleFlight<number>()
		let runs = 0
		const [first, second] = await Promise.all([
			flight.run("refresh", async () => {
				runs += 1
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 10)
				})
				return 99
			}),
			flight.run("refresh", () => {
				runs += 1
				return Promise.resolve(100)
			})
		])
		expect(runs).toBe(1)
		expect(first).toBe(99)
		expect(second).toBe(99)

		const handle = await startLoopbackCallbackServer("/auth/callback", [0])
		const pending = handle.waitForCallback(5000)
		const res = await fetch(`${handle.redirectUri}?code=abc123&state=xyz`)
		expect(res.status).toBe(200)
		const result = await pending
		expect(result.code).toBe("abc123")
		expect(result.state).toBe("xyz")
	})

	it("backgrounds slow commands after yieldAfterMs and records notifications", async () => {
		const registry = new BackgroundTaskRegistry()
		const env: VirtualToolEnvironment = {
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

		const started = await registry.runWithYield(env, "slow-cmd", { yieldAfterMs: 5 })
		expect(started.completed).toBe(false)
		expect(registry.pendingCounts().backgroundTasks).toBe(1)

		await new Promise<void>((resolve) => {
			setTimeout(resolve, 60)
		})
		expect(registry.pendingCounts().backgroundTasks).toBe(0)
		expect(registry.drainNotifications()).toHaveLength(1)
	})
})
