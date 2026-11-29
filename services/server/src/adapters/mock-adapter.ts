import { randomUUID } from "node:crypto"

import type { HarnessAdapter, HarnessId, TurnExecutionContext, TurnStreamEvent } from "@cantos/core"

import { buildPromptText } from "./helpers.ts"

interface MockAdapterOptions {
	id?: HarnessId
	chunkDelayMs?: number
}

interface MockStreamState {
	seq: number
	partIndex: number
}

const BASH_DIRECTIVE_RE = /^!bash\s+(?<command>.+)$/mu
const CHUNK_RE = /.{1,16}/gsu

function delay(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) {
		return Promise.resolve()
	}
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		const onAbort = () => {
			clearTimeout(timer)
			resolve()
		}
		if (signal.aborted) {
			onAbort()
			return
		}
		signal.addEventListener("abort", onAbort, { once: true })
	})
}

function* emitPartPair(
	turnId: string,
	part: Extract<TurnStreamEvent, { eventKind: "part_start" }>["part"],
	state: MockStreamState
): Iterable<TurnStreamEvent> {
	const index = state.partIndex++
	yield { eventKind: "part_start", turnId, seq: ++state.seq, index, part }
	yield { eventKind: "part_end", turnId, seq: ++state.seq, index, part }
}

async function* emitVirtualBashTurn(
	ctx: TurnExecutionContext,
	command: string,
	state: MockStreamState
): AsyncIterable<TurnStreamEvent> {
	const callId = `call_${randomUUID().slice(0, 8)}`
	yield* emitPartPair(
		ctx.turnId,
		{
			partKind: "harness-tool-call",
			partKey: `${ctx.turnId}:p${state.partIndex}`,
			callId,
			toolKind: { kind: "shell", command },
			rawName: "virtual_bash",
			rawArgs: { command }
		},
		state
	)
	const startedAt = Date.now()
	const execResult = await ctx.virtualEnv.exec(command)
	yield* emitPartPair(
		ctx.turnId,
		{
			partKind: "harness-tool-return",
			partKey: `${ctx.turnId}:p${state.partIndex}`,
			callId,
			content: execResult.exitCode === 0 ? execResult.stdout : `${execResult.stdout}${execResult.stderr}`,
			isError: execResult.exitCode !== 0,
			durationMs: Date.now() - startedAt
		},
		state
	)
}

async function* emitTextChunks(options: {
	turnId: string
	reply: string
	chunkDelayMs: number
	signal: AbortSignal
	state: MockStreamState
}): AsyncIterable<TurnStreamEvent> {
	const partKey = `${options.turnId}:p${options.state.partIndex}`
	yield {
		eventKind: "part_start",
		turnId: options.turnId,
		seq: ++options.state.seq,
		index: options.state.partIndex,
		part: { partKind: "text", partKey, content: "" }
	}
	let accumulated = ""
	for (const chunk of options.reply.match(CHUNK_RE) ?? [options.reply]) {
		if (!options.signal.aborted) {
			accumulated += chunk
			yield {
				eventKind: "part_delta",
				turnId: options.turnId,
				seq: ++options.state.seq,
				index: options.state.partIndex,
				delta: { deltaKind: "text", text: chunk }
			}
			// oxlint-disable-next-line eslint/no-await-in-loop -- intentional per-chunk streaming delay in mock adapter
			await delay(options.chunkDelayMs, options.signal)
		}
	}
	yield {
		eventKind: "part_end",
		turnId: options.turnId,
		seq: ++options.state.seq,
		index: options.state.partIndex,
		part: { partKind: "text", partKey, content: accumulated }
	}
	yield {
		eventKind: "turn_finished",
		turnId: options.turnId,
		seq: ++options.state.seq,
		state: options.signal.aborted ? "interrupted" : "complete",
		usage: options.signal.aborted
			? undefined
			: { inputTokens: options.reply.length, outputTokens: accumulated.length }
	}
}

/** Deterministic streaming HarnessAdapter for tests (supports "!bash <cmd>" and interrupts). */
class MockHarnessAdapter implements HarnessAdapter {
	readonly id: HarnessId
	private readonly chunkDelayMs: number
	private readonly activeControllers = new Map<string, AbortController>()

	constructor(options: MockAdapterOptions = {}) {
		this.id = options.id ?? "claude"
		this.chunkDelayMs = options.chunkDelayMs ?? 5
	}

	async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
		const localAbort = new AbortController()
		this.activeControllers.set(ctx.runId, localAbort)
		const onExternalAbort = () => localAbort.abort()
		ctx.abortSignal.addEventListener("abort", onExternalAbort, { once: true })

		try {
			yield* this.runMockTurn(ctx, localAbort.signal)
		} finally {
			ctx.abortSignal.removeEventListener("abort", onExternalAbort)
			this.activeControllers.delete(ctx.runId)
		}
	}

	private async *runMockTurn(ctx: TurnExecutionContext, signal: AbortSignal): AsyncIterable<TurnStreamEvent> {
		yield {
			eventKind: "session_bound",
			turnId: ctx.turnId,
			harnessId: this.id,
			nativeSessionId: ctx.nativeSessionId ?? `mock_${this.id}_${randomUUID().slice(0, 8)}`,
			modelId: ctx.modelId ?? `mock-${this.id}-v1`
		}
		const prompt = buildPromptText(ctx.request, ctx.handoffContext)
		const state: MockStreamState = { seq: 0, partIndex: 0 }
		const command = BASH_DIRECTIVE_RE.exec(prompt)?.groups?.command?.trim()
		if (command !== undefined) {
			yield* emitVirtualBashTurn(ctx, command, state)
		}
		yield* emitTextChunks({
			turnId: ctx.turnId,
			reply: `[${this.id}] ${prompt}`,
			chunkDelayMs: this.chunkDelayMs,
			signal,
			state
		})
	}

	interrupt(runId: string): Promise<void> {
		this.activeControllers.get(runId)?.abort()
		return Promise.resolve()
	}
}

export { MockHarnessAdapter }
export type { MockAdapterOptions }
