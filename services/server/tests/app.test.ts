import { serve } from "@hono/node-server"
import { afterEach, describe, expect, it } from "vitest"
import { z } from "zod"

import {
	ServerWsFrameSchema,
	ThreadItemSchema,
	type ServerWsFrame,
	type TurnResponse,
	type VirtualToolEnvironment
} from "@cantos/core"

import { MockHarnessAdapter } from "#/adapters/mock-adapter.ts"
import { AdapterRegistry } from "#/adapters/registry.ts"
import { createServerApp } from "#/app.ts"
import { DEV_AUTH_CONTEXT } from "#/auth/context.ts"
import { hashToken } from "#/auth/middleware.ts"
import { MemoryLiveEventBus } from "#/bus/memory-bus.ts"
import { MemoryStore } from "#/database/memory-store.ts"
import { JustBashVirtualEnvironment } from "#/runtime/virtual-env.ts"
import { createInlineTurnScheduler } from "#/workflows/scheduler.ts"

interface TestHarness {
	baseUrl: string
	wsUrl: string
	store: MemoryStore
	close: () => Promise<void>
}

const PublicIdSchema = z.object({ publicId: z.uuid() })
const SpaceResponseSchema = z.object({ space: PublicIdSchema })
const ThreadResponseSchema = z.object({ thread: PublicIdSchema })
const NativeSessionsSchema = z.record(z.string(), z.string())
const ThreadDetailSchema = z.object({
	thread: z.object({ nativeSessions: NativeSessionsSchema }),
	items: z.array(ThreadItemSchema)
})

function createVirtualEnvLookup() {
	const virtualEnvs = new Map<string, VirtualToolEnvironment>()
	return (threadPublicId: string) => {
		let env = virtualEnvs.get(threadPublicId)
		if (env === undefined) {
			env = new JustBashVirtualEnvironment({ "/vault/hello.txt": "from-vault\n" })
			virtualEnvs.set(threadPublicId, env)
		}
		return env
	}
}

function waitForListening(server: ReturnType<typeof serve>): Promise<number> {
	return new Promise((resolve, reject) => {
		const finish = () => {
			const address = server.address()
			if (address === null || typeof address === "string") {
				reject(new Error("Expected TCP server address"))
				return
			}
			resolve(address.port)
		}
		if (server.listening) {
			finish()
			return
		}
		server.once("listening", finish)
	})
}

async function startTestServer(options?: { devAuth?: boolean; chunkDelayMs?: number }): Promise<TestHarness> {
	const store = new MemoryStore()
	const bus = new MemoryLiveEventBus()
	const adapters = new AdapterRegistry([
		new MockHarnessAdapter({ id: "claude", chunkDelayMs: options?.chunkDelayMs ?? 5 }),
		new MockHarnessAdapter({ id: "pi", chunkDelayMs: options?.chunkDelayMs ?? 5 })
	])
	const scheduler = createInlineTurnScheduler({ store, bus, adapters, getVirtualEnv: createVirtualEnvLookup() })
	const { app, injectWebSocket } = createServerApp({ store, bus, scheduler, devAuth: options?.devAuth ?? true })

	const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 })
	injectWebSocket(server)
	const port = await waitForListening(server)

	return {
		baseUrl: `http://127.0.0.1:${port}`,
		wsUrl: `ws://127.0.0.1:${port}`,
		store,
		async close() {
			await scheduler.close()
			await bus.close()
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error === undefined ? resolve() : reject(error)))
			})
		}
	}
}

function collectWsFrames(
	url: string,
	stopWhen: (frame: ServerWsFrame, all: ServerWsFrame[]) => boolean,
	onReplayComplete?: () => Promise<void>
): Promise<ServerWsFrame[]> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url)
		const frames: ServerWsFrame[] = []
		const timeout = setTimeout(() => {
			ws.close()
			reject(new Error(`Timed out waiting for WS frames (received ${frames.length})`))
		}, 5000)

		ws.addEventListener("error", () => {
			clearTimeout(timeout)
			reject(new Error("WebSocket error"))
		})

		ws.addEventListener("message", (event) => {
			const parsed = ServerWsFrameSchema.parse(JSON.parse(String(event.data)))
			frames.push(parsed)
			if (parsed.frameKind === "replay_complete" && onReplayComplete !== undefined) {
				void onReplayComplete().catch((error: unknown) => {
					clearTimeout(timeout)
					ws.close()
					reject(error instanceof Error ? error : new Error(String(error)))
				})
			}
			if (stopWhen(parsed, frames)) {
				clearTimeout(timeout)
				ws.close()
				resolve(frames)
			}
		})
	})
}

function postJson(url: string, body: unknown): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body)
	})
}

async function postJsonData<TData>(url: string, body: unknown, schema: z.ZodType<TData>): Promise<TData> {
	const response = await postJson(url, body)
	const json: unknown = await response.json()
	return schema.parse(json)
}

function runTurnAndWait(server: TestHarness, threadPublicId: string, body: unknown): Promise<ServerWsFrame[]> {
	return collectWsFrames(
		`${server.wsUrl}/api/threads/${threadPublicId}/stream?afterSeq=999`,
		(frame) => frame.frameKind === "stream_event" && frame.event.eventKind === "turn_finished",
		async () => {
			const res = await postJson(`${server.baseUrl}/api/threads/${threadPublicId}/turns`, body)
			expect(res.status).toBe(202)
		}
	)
}

async function createDevThread(server: TestHarness, name: string) {
	const space = await server.store.createSpace({
		organizationId: DEV_AUTH_CONTEXT.organizationId,
		createdByUserId: DEV_AUTH_CONTEXT.userId,
		name
	})
	return server.store.createThread({
		organizationId: DEV_AUTH_CONTEXT.organizationId,
		spaceId: space.id,
		createdByUserId: DEV_AUTH_CONTEXT.userId,
		activeHarness: "claude"
	})
}

async function fetchThreadDetail(server: TestHarness, threadPublicId: string) {
	const response = await fetch(`${server.baseUrl}/api/threads/${threadPublicId}`)
	const json: unknown = await response.json()
	return ThreadDetailSchema.parse(json)
}

const harnesses: TestHarness[] = []

afterEach(async () => {
	const toClose = harnesses.splice(0)
	await Promise.all(toClose.map((harness) => harness.close()))
})

describe("cantos-server auth", () => {
	it("enforces auth when devAuth is disabled and resolves Bearer API tokens", async () => {
		const server = await startTestServer({ devAuth: false })
		harnesses.push(server)

		const unauth = await fetch(`${server.baseUrl}/api/spaces`)
		expect(unauth.status).toBe(401)

		server.store.addApiToken(hashToken("secret-token"), DEV_AUTH_CONTEXT)
		const authed = await fetch(`${server.baseUrl}/api/spaces`, {
			headers: { authorization: "Bearer secret-token" }
		})
		expect(authed.status).toBe(200)
	})
})

describe("cantos-server streaming and virtual bash", () => {
	it("streams a turn live over WebSocket, executes virtual bash, and replays via afterSeq", async () => {
		const server = await startTestServer({ chunkDelayMs: 2 })
		harnesses.push(server)
		const { space } = await postJsonData(`${server.baseUrl}/api/spaces`, { name: "Research" }, SpaceResponseSchema)
		const { thread } = await postJsonData(
			`${server.baseUrl}/api/threads`,
			{ spacePublicId: space.publicId, title: "First chat", activeHarness: "claude" },
			ThreadResponseSchema
		)

		const liveFrames = await runTurnAndWait(server, thread.publicId, { text: "!bash cat /vault/hello.txt" })
		expect(
			liveFrames.some((frame) => frame.frameKind === "stream_event" && frame.event.eventKind === "part_delta")
		).toBe(true)
		expect(
			liveFrames.some(
				(frame) =>
					frame.frameKind === "stream_event" &&
					frame.event.eventKind === "part_end" &&
					frame.event.part.partKind === "harness-tool-return" &&
					frame.event.part.content === "from-vault\n"
			)
		).toBe(true)

		const replayFrames = await collectWsFrames(
			`${server.wsUrl}/api/threads/${thread.publicId}/stream?afterSeq=1`,
			(frame) => frame.frameKind === "replay_complete"
		)
		expect(replayFrames.filter((frame) => frame.frameKind === "item").map((frame) => frame.item.seq)).toEqual([2])
	})
})

describe("cantos-server interrupt", () => {
	it("interrupts an in-flight turn via POST /interrupt", async () => {
		const server = await startTestServer({ chunkDelayMs: 40 })
		harnesses.push(server)
		const thread = await createDevThread(server, "Interrupt")

		let sentInterrupt = false
		const frames = await collectWsFrames(
			`${server.wsUrl}/api/threads/${thread.publicId}/stream?afterSeq=0`,
			(frame) => {
				if (!sentInterrupt && frame.frameKind === "stream_event" && frame.event.eventKind === "part_delta") {
					sentInterrupt = true
					void fetch(`${server.baseUrl}/api/threads/${thread.publicId}/interrupt`, { method: "POST" })
				}
				return frame.frameKind === "stream_event" && frame.event.eventKind === "turn_finished"
			},
			async () => {
				await postJson(`${server.baseUrl}/api/threads/${thread.publicId}/turns`, {
					text: "This is a long prompt that produces many chunks so we can interrupt mid-stream cleanly."
				})
			}
		)

		const finished = frames.find(
			(frame) => frame.frameKind === "stream_event" && frame.event.eventKind === "turn_finished"
		)
		expect(
			finished?.frameKind === "stream_event" && finished.event.eventKind === "turn_finished"
				? finished.event.state
				: undefined
		).toBe("interrupted")
	})
})

describe("cantos-server handoff", () => {
	it("compiles full handoff on cross-harness switch and delta handoff on switch-back", async () => {
		const server = await startTestServer({ chunkDelayMs: 0 })
		harnesses.push(server)
		const thread = await createDevThread(server, "Handoff")

		await runTurnAndWait(server, thread.publicId, { text: "Turn 1 on claude", harnessId: "claude" })
		await runTurnAndWait(server, thread.publicId, { text: "Turn 2 on pi", harnessId: "pi" })
		await runTurnAndWait(server, thread.publicId, { text: "Turn 3 back on claude", harnessId: "claude" })

		const data = await fetchThreadDetail(server, thread.publicId)
		const texts = data.items
			.filter((item): item is TurnResponse => item.kind === "response")
			.map((res) => res.parts.find((part) => part.partKind === "text")?.content ?? "")
		expect({
			sessions: Object.keys(data.thread.nativeSessions).toSorted(),
			hasFullHandoff: texts[1]?.includes('<cantos:handoff_context mode="full" from="claude">'),
			hasDeltaHandoff: texts[2]?.includes('<cantos:handoff_context mode="delta" from="pi">\n[user seq=3]')
		}).toEqual({ sessions: ["claude", "pi"], hasFullHandoff: true, hasDeltaHandoff: true })
	})
})
