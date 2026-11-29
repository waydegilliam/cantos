import type { createNodeWebSocket } from "@hono/node-ws"
import type { Context, Hono } from "hono"
import { randomUUID } from "node:crypto"
import { z } from "zod"

import type { LiveEventBus, TurnRequest } from "@cantos/core"

import { AuthContextSchema, DEV_AUTH_CONTEXT, type AuthContext, type ServerEnv } from "#/auth/context.ts"
import type { CantosStore, ThreadRecord } from "#/database/store.ts"
import type { TurnScheduler } from "#/workflows/scheduler.ts"
import { replayThreadStream } from "#/ws/stream-handler.ts"

import { ThreadCreateSchema, ThreadPostTurnSchema, type ThreadPostTurn, type ThreadPublic } from "./models.ts"

interface ThreadRoutesDeps {
	store: CantosStore
	bus: LiveEventBus
	scheduler: TurnScheduler
	devAuth: boolean
}

const noopUnsubscribe = (): Promise<void> => Promise.resolve()

function parseAfterSeq(raw: string | undefined): number {
	if (raw === undefined || raw.length === 0) {
		return 0
	}
	const parsed = Math.trunc(Number(raw))
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/** Projects an internal ThreadRecord into its public API representation. */
function toThreadPublic(record: ThreadRecord): ThreadPublic {
	const nativeSessions: Record<string, string> = {}
	for (const [key, value] of Object.entries(record.nativeSessions)) {
		if (typeof value === "string") {
			nativeSessions[key] = value
		}
	}
	return {
		publicId: record.publicId,
		spacePublicId: record.spacePublicId,
		origin: record.origin,
		title: record.title,
		executionTier: record.executionTier,
		activeHarness: record.activeHarness,
		nativeSessions,
		state: record.state,
		lastSeq: record.lastSeq,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt
	}
}

async function enqueuePostedTurn(options: {
	auth: AuthContext
	thread: ThreadRecord
	body: ThreadPostTurn
	deps: ThreadRoutesDeps
}) {
	const { auth, thread, body, deps } = options
	const targetHarness = body.harnessId ?? thread.activeHarness
	const request = await deps.store.appendThreadItem<TurnRequest>(auth.organizationId, thread.id, (seq) => ({
		kind: "request",
		id: `req_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
		seq,
		deliveryMode: body.deliveryMode,
		source: { kind: "user", actorUserId: String(auth.userId) },
		parts: [{ partKind: "user-prompt", text: body.text, targetHarness }]
	}))
	await deps.store.updateThread(thread.id, { state: "queued", activeHarness: targetHarness })
	const { taskId } = await deps.scheduler.enqueueTurn({
		organizationId: auth.organizationId,
		threadId: thread.id,
		threadPublicId: thread.publicId,
		requestId: request.id,
		harnessId: targetHarness,
		modelId: body.modelId
	})
	return { request, taskId }
}

async function handlePostTurn(ctx: Context<ServerEnv, "/api/threads/:threadPublicId/turns">, deps: ThreadRoutesDeps) {
	const auth = ctx.get("auth")
	const thread = await deps.store.getThreadByPublicId(auth.organizationId, ctx.req.param("threadPublicId"))
	if (thread === undefined) {
		return ctx.json({ error: "Thread not found" }, 404)
	}
	const body = ThreadPostTurnSchema.safeParse(await ctx.req.json().catch(() => undefined))
	if (!body.success) {
		return ctx.json({ error: "Invalid request body", details: z.treeifyError(body.error) }, 400)
	}
	return ctx.json(await enqueuePostedTurn({ auth, thread, body: body.data, deps }), 202)
}

async function resolveWsAuth(ctx: Context, deps: ThreadRoutesDeps): Promise<AuthContext | undefined> {
	const parsed = AuthContextSchema.safeParse(ctx.get("auth"))
	if (parsed.success) {
		return parsed.data
	}
	if (!deps.devAuth) {
		return undefined
	}
	const devAuth = await deps.store.resolveDevAuth()
	return devAuth ?? DEV_AUTH_CONTEXT
}

function registerThreadCrudRoutes(app: Hono<ServerEnv>, deps: ThreadRoutesDeps): void {
	app.get("/api/threads", async (ctx) => {
		const rows = await deps.store.listThreads(ctx.get("auth").organizationId, ctx.req.query("spacePublicId"))
		return ctx.json({ threads: rows.map((row) => toThreadPublic(row)) })
	})

	app.post("/api/threads", async (ctx) => {
		const auth = ctx.get("auth")
		const body = ThreadCreateSchema.safeParse(await ctx.req.json().catch(() => undefined))
		if (!body.success) {
			return ctx.json({ error: "Invalid request body", details: z.treeifyError(body.error) }, 400)
		}
		const space = await deps.store.getSpaceByPublicId(auth.organizationId, body.data.spacePublicId)
		if (space === undefined) {
			return ctx.json({ error: "Space not found" }, 404)
		}
		const thread = await deps.store.createThread({
			organizationId: auth.organizationId,
			spaceId: space.id,
			createdByUserId: auth.userId,
			title: body.data.title,
			executionTier: body.data.executionTier ?? space.defaultTier,
			activeHarness: body.data.activeHarness ?? space.defaultHarness
		})
		return ctx.json({ thread: toThreadPublic(thread) }, 201)
	})

	app.get("/api/threads/:threadPublicId", async (ctx) => {
		const thread = await deps.store.getThreadByPublicId(
			ctx.get("auth").organizationId,
			ctx.req.param("threadPublicId")
		)
		if (thread === undefined) {
			return ctx.json({ error: "Thread not found" }, 404)
		}
		const items = await deps.store.listThreadItems(thread.id, parseAfterSeq(ctx.req.query("afterSeq")))
		return ctx.json({ thread: toThreadPublic(thread), items })
	})
}

function registerThreadStreamRoute(
	app: Hono<ServerEnv>,
	nodeWs: ReturnType<typeof createNodeWebSocket>,
	deps: ThreadRoutesDeps
): void {
	app.get(
		"/api/threads/:threadPublicId/stream",
		nodeWs.upgradeWebSocket((ctx) => {
			const threadPublicId = ctx.req.param("threadPublicId")
			const afterSeq = parseAfterSeq(ctx.req.query("afterSeq"))
			const afterStreamId = ctx.req.query("afterStreamId")
			let unsubscribe = noopUnsubscribe

			return {
				async onOpen(_event, ws) {
					const auth = await resolveWsAuth(ctx, deps)
					if (auth === undefined || threadPublicId === undefined) {
						ws.close(1008, "Authentication required")
						return
					}
					unsubscribe = await replayThreadStream({
						ws,
						store: deps.store,
						bus: deps.bus,
						auth,
						threadPublicId,
						afterSeq,
						afterStreamId
					})
				},
				async onClose() {
					await unsubscribe()
					unsubscribe = noopUnsubscribe
				}
			}
		})
	)
}

/** Registers thread CRUD, turn submission, interrupt, and WebSocket stream routes. */
function registerThreadRoutes(
	app: Hono<ServerEnv>,
	nodeWs: ReturnType<typeof createNodeWebSocket>,
	deps: ThreadRoutesDeps
): void {
	registerThreadCrudRoutes(app, deps)
	app.post("/api/threads/:threadPublicId/turns", (ctx) => handlePostTurn(ctx, deps))
	app.post("/api/threads/:threadPublicId/interrupt", async (ctx) => {
		const thread = await deps.store.getThreadByPublicId(
			ctx.get("auth").organizationId,
			ctx.req.param("threadPublicId")
		)
		if (thread === undefined) {
			return ctx.json({ error: "Thread not found" }, 404)
		}
		await deps.bus.publishControl(thread.publicId, { type: "interrupt", reason: "user_requested" })
		return ctx.json({ ok: true })
	})
	registerThreadStreamRoute(app, nodeWs, deps)
}

export { registerThreadRoutes, toThreadPublic }
