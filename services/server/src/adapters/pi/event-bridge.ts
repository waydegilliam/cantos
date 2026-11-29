import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"

import type { ResponsePart, TurnStreamEvent } from "@cantos/core"

import { classifyToolKind } from "#/adapters/helpers.ts"

interface AsyncEventQueue<TItem> extends AsyncIterable<TItem> {
	enqueue: (value: TItem) => void
	close: () => void
}

/** Creates a push-based AsyncIterable queue bridging callback events into an async generator. */
function createAsyncEventQueue<TItem>(): AsyncEventQueue<TItem> {
	const buffer: TItem[] = []
	const waiters: ((result: IteratorResult<TItem>) => void)[] = []
	let closed = false

	return {
		enqueue(value) {
			if (closed) {
				return
			}
			const waiter = waiters.shift()
			if (waiter === undefined) {
				buffer.push(value)
			} else {
				waiter({ value, done: false })
			}
		},
		close() {
			if (closed) {
				return
			}
			closed = true
			while (waiters.length > 0) {
				waiters.shift()?.({ value: undefined, done: true })
			}
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					const value = buffer.shift()
					if (value !== undefined) {
						return Promise.resolve({ value, done: false })
					}
					if (closed) {
						return Promise.resolve({ value: undefined, done: true })
					}
					return new Promise((resolve) => {
						waiters.push(resolve)
					})
				}
			}
		}
	}
}

interface ActiveTextBuffer {
	kind: "text" | "thinking"
	index: number
	partKey: string
	content: string
}

interface PiEventBridge {
	nextSeq: () => number
	flushBuffer: () => void
	handle: (event: AgentSessionEvent) => void
}

interface BridgeState {
	turnId: string
	queue: AsyncEventQueue<TurnStreamEvent>
	seq: number
	partIndex: number
	activeBuffer: ActiveTextBuffer | undefined
	toolStartTimes: Map<string, number>
}

function buildTextPart(kind: "text" | "thinking", partKey: string, content: string): ResponsePart {
	return kind === "text"
		? { partKind: "text", partKey, content }
		: { partKind: "thinking", partKey, content, harnessId: "pi" }
}

function flushActiveBuffer(state: BridgeState): void {
	if (state.activeBuffer === undefined) {
		return
	}
	const current = state.activeBuffer
	state.activeBuffer = undefined
	const part = buildTextPart(current.kind, current.partKey, current.content)
	state.queue.enqueue({ eventKind: "part_end", turnId: state.turnId, seq: ++state.seq, index: current.index, part })
}

function pushTextDelta(state: BridgeState, kind: "text" | "thinking", deltaText: string): void {
	if (state.activeBuffer?.kind !== kind) {
		flushActiveBuffer(state)
		const index = state.partIndex++
		const partKey = `${state.turnId}:p${index}`
		state.activeBuffer = { kind, index, partKey, content: "" }
		state.queue.enqueue({
			eventKind: "part_start",
			turnId: state.turnId,
			seq: ++state.seq,
			index,
			part: buildTextPart(kind, partKey, "")
		})
	}
	state.activeBuffer.content += deltaText
	state.queue.enqueue({
		eventKind: "part_delta",
		turnId: state.turnId,
		seq: ++state.seq,
		index: state.activeBuffer.index,
		delta: kind === "text" ? { deltaKind: "text", text: deltaText } : { deltaKind: "thinking", text: deltaText }
	})
}

function emitImmediatePart(state: BridgeState, part: ResponsePart, index: number): void {
	state.queue.enqueue({ eventKind: "part_start", turnId: state.turnId, seq: ++state.seq, index, part })
	state.queue.enqueue({ eventKind: "part_end", turnId: state.turnId, seq: ++state.seq, index, part })
}

function handleToolStart(
	state: BridgeState,
	event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>
): void {
	flushActiveBuffer(state)
	state.toolStartTimes.set(event.toolCallId, Date.now())
	const index = state.partIndex++
	emitImmediatePart(
		state,
		{
			partKind: "harness-tool-call",
			partKey: `${state.turnId}:p${index}`,
			callId: event.toolCallId,
			toolKind: classifyToolKind(event.toolName, event.args),
			rawName: event.toolName,
			rawArgs: event.args
		},
		index
	)
}

function handleToolEnd(state: BridgeState, event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): void {
	const startedAt = state.toolStartTimes.get(event.toolCallId)
	state.toolStartTimes.delete(event.toolCallId)
	const index = state.partIndex++
	emitImmediatePart(
		state,
		{
			partKind: "harness-tool-return",
			partKey: `${state.turnId}:p${index}`,
			callId: event.toolCallId,
			content: event.result,
			isError: event.isError,
			durationMs: startedAt === undefined ? undefined : Date.now() - startedAt
		},
		index
	)
}

function handlePiEvent(state: BridgeState, event: AgentSessionEvent): void {
	if (event.type === "message_update") {
		const update = event.assistantMessageEvent
		if (update.type === "text_delta" || update.type === "thinking_delta") {
			pushTextDelta(state, update.type === "text_delta" ? "text" : "thinking", update.delta)
		}
	} else if (event.type === "tool_execution_start") {
		handleToolStart(state, event)
	} else if (event.type === "tool_execution_end") {
		handleToolEnd(state, event)
	}
}

/** Creates a stateful translator converting Pi AgentSessionEvents into canonical TurnStreamEvents. */
function createPiEventBridge(turnId: string, queue: AsyncEventQueue<TurnStreamEvent>): PiEventBridge {
	const state: BridgeState = {
		turnId,
		queue,
		seq: 0,
		partIndex: 0,
		activeBuffer: undefined,
		toolStartTimes: new Map()
	}
	return {
		nextSeq: () => ++state.seq,
		flushBuffer: () => flushActiveBuffer(state),
		handle: (event) => handlePiEvent(state, event)
	}
}

export { createAsyncEventQueue, createPiEventBridge }
export type { AsyncEventQueue, PiEventBridge }
