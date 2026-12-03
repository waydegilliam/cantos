import {
	BackgroundTaskRegistry,
	compressGzip,
	compressZstd,
	fetchWithRetry,
	generatePkce,
	HarnessHttpError,
	parseSseStream,
	readJsonFile,
	SingleFlight,
	startLoopbackCallbackServer,
	writePrivateJsonFile
} from "#/index.ts"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import type { HarnessToolEnvironment } from "@cantos/core"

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

	it("retries transient network errors and honors x-should-retry: false", async () => {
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
				retry: { maxRetries: 3, initialDelayMs: 1 }
			})
		).rejects.toBeInstanceOf(HarnessHttpError)
		expect(optOutCalls).toBe(1)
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

		const started = await registry.runWithYield(env, "slow-cmd", { yieldAfterMs: 5 })
		expect(started.completed).toBe(false)
		expect(registry.pendingCounts().backgroundTasks).toBe(1)

		await new Promise<void>((resolve) => {
			setTimeout(resolve, 60)
		})
		expect(registry.pendingCounts().backgroundTasks).toBe(0)
		expect(registry.drainNotifications()).toHaveLength(1)
	})

	it("escapes HTML in OAuth error callbacks, handles early errors, and suppresses killed task notifications", async () => {
		const handle = await startLoopbackCallbackServer("/auth/callback", [0])
		const errRes = await fetch(
			`${handle.redirectUri}?error=access_denied&error_description=%3Cscript%3Exss%3C/script%3E`
		)
		expect(errRes.status).toBe(400)
		const html = await errRes.text()
		expect(html).not.toContain("<script>")
		expect(html).toContain("&lt;script&gt;xss&lt;/script&gt;")
		await expect(handle.waitForCallback(1000)).rejects.toThrow(/OAuth login rejected/u)

		const dir = mkdtempSync(join(tmpdir(), "cantos-runtime-test-"))
		try {
			const filePath = join(dir, "creds.json")
			expect(await readJsonFile(filePath)).toBeUndefined()
			await writePrivateJsonFile(filePath, { token: "secret" })
			expect(await readJsonFile(filePath)).toEqual({ token: "secret" })
			expect(statSync(filePath).mode & 0o777).toBe(0o600)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}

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
		const started = await registry.runWithYield(env, "kill-me", { forceBackground: true })
		expect(registry.kill(started.taskId)).toBe(true)
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50)
		})
		expect(registry.get(started.taskId)?.status).toBe("killed")
		expect(registry.drainNotifications()).toHaveLength(0)
	})
})
