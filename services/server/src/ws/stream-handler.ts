import type { WSContext } from "hono/ws"

import type { LiveEventBus, ServerWsFrame } from "@cantos/core"

import type { AuthContext } from "#/auth/context.ts"
import type { CantosStore } from "#/database/store.ts"

interface ReplayOptions {
	ws: WSContext
	store: CantosStore
	bus: LiveEventBus
	auth: AuthContext
	threadPublicId: string
	afterSeq: number
	afterStreamId: string | undefined
}

async function sendPersistedItems(options: {
	store: CantosStore
	threadId: number
	afterSeq: number
	sendFrame: (frame: ServerWsFrame) => void
}): Promise<number> {
	const persistedItems = await options.store.listThreadItems(options.threadId, options.afterSeq)
	let lastSeq = options.afterSeq
	for (const item of persistedItems) {
		lastSeq = Math.max(lastSeq, item.seq)
		options.sendFrame({ frameKind: "item", item })
	}
	return lastSeq
}

async function sendBufferedLiveEvents(options: {
	bus: LiveEventBus
	threadPublicId: string
	afterStreamId: string | undefined
	seenStreamIds: Set<string>
	sendFrame: (frame: ServerWsFrame) => void
}): Promise<void> {
	const buffered = await options.bus.readStreamEvents(options.threadPublicId, options.afterStreamId)
	for (const envelope of buffered) {
		options.seenStreamIds.add(envelope.id)
		options.sendFrame({ frameKind: "stream_event", streamId: envelope.id, event: envelope.event })
	}
}

function flushPendingFrames(
	pendingLive: { id: string; frame: ServerWsFrame }[],
	seenStreamIds: Set<string>,
	sendFrame: (frame: ServerWsFrame) => void
): void {
	for (const queued of pendingLive) {
		if (!seenStreamIds.has(queued.id)) {
			seenStreamIds.add(queued.id)
			sendFrame(queued.frame)
		}
	}
}

function createReplayState(ws: WSContext) {
	const sendFrame = (frame: ServerWsFrame) => ws.send(JSON.stringify(frame))
	const seenStreamIds = new Set<string>()
	const pendingLive: { id: string; frame: ServerWsFrame }[] = []
	let replaying = true
	return {
		sendFrame,
		seenStreamIds,
		onLiveEnvelope: (id: string, frame: ServerWsFrame) => {
			if (replaying) {
				pendingLive.push({ id, frame })
			} else if (!seenStreamIds.has(id)) {
				seenStreamIds.add(id)
				sendFrame(frame)
			}
		},
		finishReplay: (lastSeq: number) => {
			sendFrame({ frameKind: "replay_complete", lastSeq })
			replaying = false
			flushPendingFrames(pendingLive, seenStreamIds, sendFrame)
		}
	}
}

/** Replays persisted items after afterSeq, drains buffered live frames, and subscribes a WS client. */
async function replayThreadStream(options: ReplayOptions): Promise<() => Promise<void>> {
	const thread = await options.store.getThreadByPublicId(options.auth.organizationId, options.threadPublicId)
	if (thread === undefined) {
		options.ws.close(1008, "Thread not found")
		return () => Promise.resolve()
	}

	const replay = createReplayState(options.ws)
	const unsubscribe = await options.bus.subscribeStreamEvents(thread.publicId, (envelope) => {
		replay.onLiveEnvelope(envelope.id, { frameKind: "stream_event", streamId: envelope.id, event: envelope.event })
	})
	const lastSeq = await sendPersistedItems({
		store: options.store,
		threadId: thread.id,
		afterSeq: options.afterSeq,
		sendFrame: replay.sendFrame
	})
	await (thread.state === "queued" || thread.state === "incomplete"
		? sendBufferedLiveEvents({
				bus: options.bus,
				threadPublicId: thread.publicId,
				afterStreamId: options.afterStreamId,
				seenStreamIds: replay.seenStreamIds,
				sendFrame: replay.sendFrame
			})
		: Promise.resolve())
	replay.finishReplay(lastSeq)
	return unsubscribe
}

export { replayThreadStream }
export type { ReplayOptions }
