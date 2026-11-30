import { describe, expect, it } from "vitest"

import { TurnStreamEventSchema, type VirtualToolEnvironment } from "@cantos/core"

import {
	BackgroundTaskRegistry,
	compressGzip,
	compressZstd,
	fetchWithRetry,
	generatePkce,
	GoogleAdcProvider,
	InMemorySessionStore,
	parseSseStream,
	promoteToolKind,
	SingleFlight,
	startLoopbackCallbackServer,
	TurnEventBuilder
} from "#/index.ts"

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

describe("OAuth PKCE & SingleFlight", () => {
	it("generates S256 PKCE pairs and deduplicates concurrent refreshes", async () => {
		const pkce = generatePkce()
		expect(pkce.verifier.length).toBeGreaterThan(20)
		expect(pkce.challenge.length).toBeGreaterThan(20)
		expect(pkce.state.length).toBeGreaterThan(10)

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
	})

	it("accepts loopback OAuth callbacks", async () => {
		const handle = await startLoopbackCallbackServer("/auth/callback", [0])
		const pending = handle.waitForCallback(5000)
		const res = await fetch(`${handle.redirectUri}?code=abc123&state=xyz`)
		expect(res.status).toBe(200)
		const result = await pending
		expect(result.code).toBe("abc123")
		expect(result.state).toBe("xyz")
	})
})

describe("GoogleAdcProvider", () => {
	it("resolves GOOGLE_OAUTH_ACCESS_TOKEN directly", async () => {
		const provider = new GoogleAdcProvider({
			env: { GOOGLE_OAUTH_ACCESS_TOKEN: "tok-123", GOOGLE_CLOUD_QUOTA_PROJECT: "proj-1" }
		})
		const token = await provider.getToken()
		expect(token.accessToken).toBe("tok-123")
		expect(token.quotaProjectId).toBe("proj-1")
	})
})

describe("TurnEventBuilder & BackgroundTaskRegistry", () => {
	it("emits schema-valid TurnStreamEvents and promotes tool kinds", () => {
		const builder = new TurnEventBuilder("turn_1")
		const bound = builder.sessionBound("claude", "sess_1", "claude-opus-5-5")
		const opened = builder.openPart({ partKind: "text", partKey: "p0", content: "" })
		const delta = builder.delta(opened.index, { deltaKind: "text", text: "hi" })
		const closed = builder.closePart(opened.index, { partKind: "text", partKey: "p0", content: "hi" })
		const finished = builder.finish("complete", { usage: { inputTokens: 10, outputTokens: 2 } })

		for (const event of [bound, opened.event, delta, closed, finished]) {
			expect(TurnStreamEventSchema.safeParse(event).success).toBe(true)
		}
		expect(promoteToolKind("Bash", { command: "ls -la" })).toEqual({
			kind: "shell",
			command: "ls -la",
			cwd: undefined
		})
		expect(promoteToolKind("apply_patch", "*** Begin Patch")).toEqual({
			kind: "file_edit",
			path: "",
			diff: "*** Begin Patch"
		})
		expect(promoteToolKind("read_file", { Path: "/tmp/a.ts" })).toEqual({ kind: "file_read", path: "/tmp/a.ts" })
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
		const notes = registry.drainNotifications()
		expect(notes).toHaveLength(1)
		expect(notes[0]?.taskId).toBe(started.taskId)

		const store = new InMemorySessionStore<{ step: number }>()
		await store.save("s1", { step: 1 })
		expect(await store.load("s1")).toEqual({ step: 1 })
	})
})
