import { randomUUID } from "node:crypto"

import {
	compileHandoffContext,
	type ExecutionTier,
	type HarnessId,
	type LiveEventBus,
	type TerminalRunState,
	type TurnRequest,
	type TurnResponse,
	type TurnStreamEvent,
	type TurnUsage,
	type VirtualToolEnvironment
} from "@cantos/core"

import type { AdapterRegistry } from "#/adapters/registry.ts"
import type { CantosStore } from "#/database/store.ts"

interface RunTurnParams {
	organizationId: number
	threadId: number
	threadPublicId: string
	requestId: string
	harnessId: HarnessId
	modelId?: string
}

interface TurnJobResult {
	responseId: string
	state: TerminalRunState
}

interface TurnExecutionDeps {
	store: CantosStore
	bus: LiveEventBus
	adapters: AdapterRegistry
	getVirtualEnv: (threadPublicId: string) => VirtualToolEnvironment
}

interface StepRunner {
	step: <TResult>(name: string, fn: () => Promise<TResult>) => Promise<TResult>
	heartbeat?: () => Promise<void>
}

interface PreparedTurn {
	spacePublicId: string
	executionTier: ExecutionTier
	request: TurnRequest
	responseId: string
	existingSessionId: string | undefined
	handoffContext: string | undefined
}

async function loadTurnInputs(params: RunTurnParams, store: CantosStore) {
	const thread = await store.getThreadByPublicId(params.organizationId, params.threadPublicId)
	if (thread === undefined) {
		throw new Error(`Thread not found: ${params.threadPublicId}`)
	}
	const items = await store.listThreadItems(thread.id)
	const requestItem = items.find(
		(item): item is TurnRequest => item.kind === "request" && item.id === params.requestId
	)
	if (requestItem === undefined) {
		throw new Error(`TurnRequest not found: ${params.requestId}`)
	}
	return { thread, items, requestItem }
}

async function prepareTurn(params: RunTurnParams, deps: TurnExecutionDeps): Promise<PreparedTurn> {
	const { thread, items, requestItem } = await loadTurnInputs(params, deps.store)
	const priorItems = items.filter((item) => item.seq < requestItem.seq)
	const existingSessionId = thread.nativeSessions[params.harnessId]
	const compiledHandoff = compileHandoffContext(priorItems, params.harnessId, existingSessionId !== undefined)

	const response = await deps.store.appendThreadItem<TurnResponse>(params.organizationId, thread.id, (seq) => ({
		kind: "response",
		id: `res_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
		seq,
		parentItemId: requestItem.id,
		harnessId: params.harnessId,
		modelId: params.modelId,
		nativeSessionId: existingSessionId,
		state: "incomplete",
		parts: []
	}))

	await deps.store.updateThread(thread.id, { state: "incomplete", activeHarness: params.harnessId })
	return {
		spacePublicId: thread.spacePublicId,
		executionTier: thread.executionTier,
		request: requestItem,
		responseId: response.id,
		existingSessionId,
		handoffContext: compiledHandoff?.content
	}
}

async function persistStreamEvent(options: {
	threadId: number
	responseId: string
	event: TurnStreamEvent
	deps: TurnExecutionDeps
	stepRunner?: StepRunner
}): Promise<void> {
	const { threadId, responseId, event, deps, stepRunner } = options
	if (event.eventKind === "session_bound") {
		const latestThread = await deps.store.getThreadById(threadId)
		if (latestThread !== undefined) {
			await deps.store.updateThread(threadId, {
				nativeSessions: { ...latestThread.nativeSessions, [event.harnessId]: event.nativeSessionId }
			})
		}
		await deps.store.updateTurnResponse(threadId, responseId, {
			nativeSessionId: event.nativeSessionId,
			modelId: event.modelId
		})
	} else if (event.eventKind === "part_start" || event.eventKind === "part_end") {
		await deps.store.upsertTurnResponsePart(threadId, responseId, event.part)
		await stepRunner?.heartbeat?.()
	}
}

async function consumeAdapterStream(options: {
	stream: AsyncIterable<TurnStreamEvent>
	threadId: number
	threadPublicId: string
	responseId: string
	deps: TurnExecutionDeps
	stepRunner?: StepRunner
}): Promise<{ finalState: TerminalRunState; finalUsage: TurnUsage | undefined }> {
	const result: { finalState: TerminalRunState; finalUsage: TurnUsage | undefined } = {
		finalState: "complete",
		finalUsage: undefined
	}

	for await (const event of options.stream) {
		await options.deps.bus.publishStreamEvent(options.threadPublicId, event)
		await persistStreamEvent({
			threadId: options.threadId,
			responseId: options.responseId,
			event,
			deps: options.deps,
			stepRunner: options.stepRunner
		})
		if (event.eventKind === "turn_finished") {
			result.finalState = event.state
			result.finalUsage = event.usage
		}
	}
	return result
}

function buildExecutionContext(options: {
	runId: string
	params: RunTurnParams
	prepared: PreparedTurn
	deps: TurnExecutionDeps
	abortSignal: AbortSignal
}) {
	const { runId, params, prepared, deps, abortSignal } = options
	return {
		runId,
		turnId: prepared.responseId,
		threadId: params.threadPublicId,
		spaceId: prepared.spacePublicId,
		harnessId: params.harnessId,
		executionTier: prepared.executionTier,
		request: prepared.request,
		handoffContext: prepared.handoffContext,
		nativeSessionId: prepared.existingSessionId,
		modelId: params.modelId,
		virtualEnv: deps.getVirtualEnv(params.threadPublicId),
		abortSignal
	}
}

function subscribeInterrupt(options: {
	bus: LiveEventBus
	threadPublicId: string
	runId: string
	abortController: AbortController
	interrupt: (runId: string) => Promise<void>
}): Promise<() => Promise<void>> {
	return options.bus.subscribeControl(options.threadPublicId, (signal) => {
		if (signal.type === "interrupt") {
			options.abortController.abort()
			void options.interrupt(options.runId)
		}
	})
}

async function reportTurnFailure(options: {
	bus: LiveEventBus
	threadPublicId: string
	responseId: string
	aborted: boolean
	error: unknown
}): Promise<{ finalState: TerminalRunState; finalUsage: undefined }> {
	const finalState: TerminalRunState = options.aborted ? "interrupted" : "failed"
	const errorMessage = options.error instanceof Error ? options.error.message : String(options.error)
	await options.bus.publishStreamEvent(options.threadPublicId, {
		eventKind: "turn_finished",
		turnId: options.responseId,
		seq: 0,
		state: finalState,
		errorMessage
	})
	return { finalState, finalUsage: undefined }
}

async function runHarnessTurn(options: {
	params: RunTurnParams
	prepared: PreparedTurn
	deps: TurnExecutionDeps
	stepRunner?: StepRunner
}): Promise<{ finalState: TerminalRunState; finalUsage: TurnUsage | undefined }> {
	const { params, prepared, deps, stepRunner } = options
	const adapter = deps.adapters.get(params.harnessId)
	const runId = `run_${randomUUID().replaceAll("-", "").slice(0, 16)}`
	const abortController = new AbortController()
	const unsubscribeControl = await subscribeInterrupt({
		bus: deps.bus,
		threadPublicId: params.threadPublicId,
		runId,
		abortController,
		interrupt: (id) => adapter.interrupt(id)
	})
	try {
		const stream = adapter.streamTurn(
			buildExecutionContext({ runId, params, prepared, deps, abortSignal: abortController.signal })
		)
		return await consumeAdapterStream({
			stream,
			threadId: params.threadId,
			threadPublicId: params.threadPublicId,
			responseId: prepared.responseId,
			deps,
			stepRunner
		})
	} catch (error) {
		return await reportTurnFailure({
			bus: deps.bus,
			threadPublicId: params.threadPublicId,
			responseId: prepared.responseId,
			aborted: abortController.signal.aborted,
			error
		})
	} finally {
		await unsubscribeControl()
	}
}

/** Runs the 3-step turn lifecycle: prepare handoff, stream harness execution, and finalize state. */
async function executeTurnPipeline(
	params: RunTurnParams,
	deps: TurnExecutionDeps,
	stepRunner?: StepRunner
): Promise<TurnJobResult> {
	const runStep = <TResult>(name: string, fn: () => Promise<TResult>): Promise<TResult> =>
		stepRunner === undefined ? fn() : stepRunner.step(name, fn)

	const prepared = await runStep("prepare-turn", () => prepareTurn(params, deps))
	const outcome = await runStep("execute-harness", () => runHarnessTurn({ params, prepared, deps, stepRunner }))

	await runStep("finalize-turn", async () => {
		await deps.store.updateTurnResponse(params.threadId, prepared.responseId, {
			state: outcome.finalState,
			usage: outcome.finalUsage
		})
		await deps.store.updateThread(params.threadId, { state: outcome.finalState })
	})

	return { responseId: prepared.responseId, state: outcome.finalState }
}

export { executeTurnPipeline }
export type { RunTurnParams, TurnExecutionDeps, TurnJobResult }
