import type { ControlSignal, LiveEventBus, StreamEventEnvelope, TurnStreamEvent } from "@cantos/core"

const MAX_RING_SIZE = 200

/** In-memory LiveEventBus with a bounded ring buffer for unit and integration tests. */
class MemoryLiveEventBus implements LiveEventBus {
	private readonly streamListeners = new Map<string, Set<(envelope: StreamEventEnvelope) => void>>()
	private readonly controlListeners = new Map<string, Set<(signal: ControlSignal) => void>>()
	private readonly rings = new Map<string, StreamEventEnvelope[]>()
	private counter = 0

	private appendToRing(threadId: string, envelope: StreamEventEnvelope): void {
		const ring = this.rings.get(threadId) ?? []
		ring.push(envelope)
		if (ring.length > MAX_RING_SIZE) {
			ring.splice(0, ring.length - MAX_RING_SIZE)
		}
		this.rings.set(threadId, ring)
	}

	publishStreamEvent(threadId: string, event: TurnStreamEvent): Promise<string> {
		this.counter += 1
		const id = `${Date.now()}-${this.counter}`
		const envelope: StreamEventEnvelope = { id, event }
		this.appendToRing(threadId, envelope)
		for (const listener of this.streamListeners.get(threadId) ?? []) {
			listener(envelope)
		}
		return Promise.resolve(id)
	}

	readStreamEvents(threadId: string, afterId?: string): Promise<StreamEventEnvelope[]> {
		const ring = this.rings.get(threadId) ?? []
		if (afterId === undefined || afterId.length === 0) {
			return Promise.resolve([...ring])
		}
		const index = ring.findIndex((entry) => entry.id === afterId)
		return Promise.resolve(index === -1 ? [...ring] : ring.slice(index + 1))
	}

	subscribeStreamEvents(
		threadId: string,
		onEvent: (envelope: StreamEventEnvelope) => void
	): Promise<() => Promise<void>> {
		const listeners = this.streamListeners.get(threadId) ?? new Set()
		listeners.add(onEvent)
		this.streamListeners.set(threadId, listeners)
		return Promise.resolve(() => {
			listeners.delete(onEvent)
			return Promise.resolve()
		})
	}

	publishControl(threadId: string, signal: ControlSignal): Promise<void> {
		const listeners = this.controlListeners.get(threadId)
		if (listeners !== undefined) {
			for (const listener of listeners) {
				listener(signal)
			}
		}
		return Promise.resolve()
	}

	subscribeControl(threadId: string, onSignal: (signal: ControlSignal) => void): Promise<() => Promise<void>> {
		const listeners = this.controlListeners.get(threadId) ?? new Set()
		listeners.add(onSignal)
		this.controlListeners.set(threadId, listeners)
		return Promise.resolve(() => {
			listeners.delete(onSignal)
			return Promise.resolve()
		})
	}

	close(): Promise<void> {
		this.streamListeners.clear()
		this.controlListeners.clear()
		this.rings.clear()
		return Promise.resolve()
	}
}

export { MemoryLiveEventBus }
