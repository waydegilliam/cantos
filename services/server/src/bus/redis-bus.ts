import { Redis } from "ioredis"
import { z } from "zod"

import {
	ControlSignalSchema,
	TurnStreamEventSchema,
	type ControlSignal,
	type LiveEventBus,
	type StreamEventEnvelope,
	type TurnStreamEvent
} from "@cantos/core"

const STREAM_MAX_LEN = 200
const STREAM_TTL_SECONDS = 3600

const PubSubEnvelopeSchema = z.object({
	id: z.string(),
	event: TurnStreamEventSchema
})

function streamKey(threadId: string): string {
	return `cantos:stream:${threadId}`
}

function liveChannel(threadId: string): string {
	return `cantos:live:${threadId}`
}

function controlChannel(threadId: string): string {
	return `cantos:ctrl:${threadId}`
}

function dispatchStreamMessage(message: string, listeners: Set<(envelope: StreamEventEnvelope) => void>): void {
	try {
		const parsed = PubSubEnvelopeSchema.safeParse(JSON.parse(message))
		if (!parsed.success) {
			return
		}
		for (const listener of listeners) {
			listener(parsed.data)
		}
	} catch {
		// Ignore malformed ephemeral messages
	}
}

function dispatchControlMessage(message: string, listeners: Set<(signal: ControlSignal) => void>): void {
	try {
		const parsed = ControlSignalSchema.safeParse(JSON.parse(message))
		if (!parsed.success) {
			return
		}
		for (const listener of listeners) {
			listener(parsed.data)
		}
	} catch {
		// Ignore malformed control signals
	}
}

/** Valkey/Redis LiveEventBus using capped Streams for replay and Pub/Sub for live fan-out. */
class RedisLiveEventBus implements LiveEventBus {
	private readonly publisher: Redis
	private readonly subscriber: Redis
	private readonly streamListeners = new Map<string, Set<(envelope: StreamEventEnvelope) => void>>()
	private readonly controlListeners = new Map<string, Set<(signal: ControlSignal) => void>>()

	constructor(redisUrl: string) {
		this.publisher = new Redis(redisUrl, { maxRetriesPerRequest: 3 })
		this.subscriber = new Redis(redisUrl, { maxRetriesPerRequest: 3 })
		this.subscriber.on("message", (channel, message) => {
			const streamSet = this.streamListeners.get(channel)
			if (streamSet !== undefined) {
				dispatchStreamMessage(message, streamSet)
				return
			}
			const controlSet = this.controlListeners.get(channel)
			if (controlSet !== undefined) {
				dispatchControlMessage(message, controlSet)
			}
		})
	}

	async publishStreamEvent(threadId: string, event: TurnStreamEvent): Promise<string> {
		const key = streamKey(threadId)
		const id = await this.publisher.xadd(
			key,
			"MAXLEN",
			"~",
			String(STREAM_MAX_LEN),
			"*",
			"data",
			JSON.stringify(event)
		)
		if (id === null || id.length === 0) {
			throw new Error(`Failed to append to Redis stream ${key}`)
		}
		await this.publisher.expire(key, STREAM_TTL_SECONDS)
		await this.publisher.publish(liveChannel(threadId), JSON.stringify({ id, event }))
		return id
	}

	async readStreamEvents(threadId: string, afterId?: string): Promise<StreamEventEnvelope[]> {
		const start = afterId !== undefined && afterId.length > 0 ? `(${afterId}` : "-"
		const rows = await this.publisher.xrange(streamKey(threadId), start, "+")
		return rows.flatMap(([id, fields]) => {
			const dataIndex = fields.indexOf("data")
			const raw = dataIndex === -1 ? undefined : fields[dataIndex + 1]
			if (raw === undefined) {
				return []
			}
			const parsed = TurnStreamEventSchema.safeParse(JSON.parse(raw))
			return parsed.success ? [{ id, event: parsed.data }] : []
		})
	}

	async subscribeStreamEvents(
		threadId: string,
		onEvent: (envelope: StreamEventEnvelope) => void
	): Promise<() => Promise<void>> {
		const channel = liveChannel(threadId)
		let listeners = this.streamListeners.get(channel)
		if (listeners === undefined) {
			listeners = new Set()
			this.streamListeners.set(channel, listeners)
			await this.subscriber.subscribe(channel)
		}
		listeners.add(onEvent)

		return async () => {
			const set = this.streamListeners.get(channel)
			if (set === undefined) {
				return
			}
			set.delete(onEvent)
			if (set.size === 0) {
				this.streamListeners.delete(channel)
				await this.subscriber.unsubscribe(channel)
			}
		}
	}

	async publishControl(threadId: string, signal: ControlSignal): Promise<void> {
		await this.publisher.publish(controlChannel(threadId), JSON.stringify(signal))
	}

	async subscribeControl(threadId: string, onSignal: (signal: ControlSignal) => void): Promise<() => Promise<void>> {
		const channel = controlChannel(threadId)
		let listeners = this.controlListeners.get(channel)
		if (listeners === undefined) {
			listeners = new Set()
			this.controlListeners.set(channel, listeners)
			await this.subscriber.subscribe(channel)
		}
		listeners.add(onSignal)

		return async () => {
			const set = this.controlListeners.get(channel)
			if (set === undefined) {
				return
			}
			set.delete(onSignal)
			if (set.size === 0) {
				this.controlListeners.delete(channel)
				await this.subscriber.unsubscribe(channel)
			}
		}
	}

	async close(): Promise<void> {
		this.streamListeners.clear()
		this.controlListeners.clear()
		await Promise.all([this.publisher.quit(), this.subscriber.quit()])
	}
}

export { RedisLiveEventBus }
