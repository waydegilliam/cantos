import { resolveCodexCredential } from "#/client/auth.ts"
import {
	type CodexInputItem,
	type CodexResponseResult,
	type CodexStreamCallbacks,
	type CodexToolCall,
	streamCodexResponse
} from "#/client/responses.ts"
import { historyToCodexInput, pushCodexToolInput, pushCodexToolOutput } from "#/history.ts"
import { loadCodexInstructions } from "#/prompts.ts"
import { executeCodexTool, getNativeCodexTools } from "#/tools/registry.ts"
import { randomUUID } from "node:crypto"

import {
	type ConversationItemProvider,
	type HarnessAdapter,
	type HarnessRunContext,
	MODEL_DEFAULTS,
	ModelId,
	type ModelThinkingLevel,
	type ResponseStreamEvent,
	type ResponseUsage
} from "@cantos/core"
import {
	addResponseUsage,
	BackgroundTaskRegistry,
	emitToolCallExecution,
	formatResponseErrorEvent,
	makeAssistantMessageItem,
	makeReasoningItem
} from "@cantos/harness-runtime"

const MAX_TOOL_ROUNDS = 48

interface CodexHarnessAdapterOptions {
	compressBody?: boolean
	fetchImpl?: typeof fetch
}

function mapReasoningEffort(level: ModelThinkingLevel | undefined): string | undefined {
	if (level === undefined || level === "none") {
		return undefined
	}
	return level === "max" ? "xhigh" : level
}

function createDeltaCollector(
	queuedEvents: ResponseStreamEvent[],
	provider: ConversationItemProvider
): { callbacks: CodexStreamCallbacks; finalize: (texts: { reasoningText: string; outputText: string }) => void } {
	const ids: { text?: string; reasoning?: string } = {}
	return {
		callbacks: {
			onReasoningDelta(delta) {
				if (ids.reasoning === undefined) {
					ids.reasoning = `item_${randomUUID()}`
					queuedEvents.push({
						type: "response.output_item.added",
						item: makeReasoningItem(ids.reasoning, "", { provider })
					})
				}
				queuedEvents.push({ type: "response.reasoning_summary_text.delta", item_id: ids.reasoning, delta })
			},
			onTextDelta(delta) {
				if (ids.text === undefined) {
					ids.text = `item_${randomUUID()}`
					queuedEvents.push({
						type: "response.output_item.added",
						item: makeAssistantMessageItem(ids.text, "", provider)
					})
				}
				queuedEvents.push({ type: "response.output_text.delta", item_id: ids.text, delta })
			}
		},
		finalize({ reasoningText, outputText }) {
			if (ids.reasoning !== undefined) {
				queuedEvents.push({
					type: "response.output_item.done",
					item: makeReasoningItem(ids.reasoning, reasoningText, { provider })
				})
			}
			if (ids.text !== undefined) {
				queuedEvents.push({
					type: "response.output_item.done",
					item: makeAssistantMessageItem(ids.text, outputText, provider)
				})
			}
		}
	}
}

async function* runSingleCodexToolCall(
	call: CodexToolCall,
	ctx: {
		run: HarnessRunContext
		provider: ConversationItemProvider
		tasks: BackgroundTaskRegistry
		input: CodexInputItem[]
	}
): AsyncGenerator<ResponseStreamEvent> {
	pushCodexToolInput(ctx.input, call)
	const result = yield* emitToolCallExecution(
		{ callId: call.callId, name: call.name, arguments: call.rawInput, isCustom: call.kind === "custom" },
		ctx.provider,
		() => executeCodexTool({ name: call.name, rawInput: call.rawInput }, ctx.run.virtualEnv, ctx.tasks)
	)
	pushCodexToolOutput(ctx.input, call, result.output)
}

interface CodexRunState {
	run: HarnessRunContext
	model: ModelId
	provider: ConversationItemProvider
	compressBody: boolean
	fetchImpl: typeof fetch
	tasks: BackgroundTaskRegistry
	totalUsage: ResponseUsage
}

interface CodexSession {
	auth: Awaited<ReturnType<typeof resolveCodexCredential>>
	instructions: string
	tools: ReturnType<typeof getNativeCodexTools>
	input: CodexInputItem[]
	turnState?: string
}

function recordRoundOutput(state: CodexRunState, session: CodexSession, response: CodexResponseResult): void {
	session.turnState = response.turnState ?? session.turnState
	addResponseUsage(state.totalUsage, response.usage)
	if (response.outputText.length > 0) {
		session.input.push({
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: response.outputText }]
		})
	}
}

async function* runOneCodexRound(
	state: CodexRunState,
	session: CodexSession
): AsyncGenerator<ResponseStreamEvent, boolean> {
	const queuedEvents: ResponseStreamEvent[] = []
	const collector = createDeltaCollector(queuedEvents, state.provider)
	const response = await streamCodexResponse({
		auth: session.auth,
		compressBody: state.compressBody,
		sessionId: state.run.conversationId,
		turnState: session.turnState,
		model: state.model,
		instructions: session.instructions,
		input: session.input,
		tools: session.tools,
		reasoningEffort: mapReasoningEffort(state.run.thinking),
		signal: state.run.abortSignal,
		fetchImpl: state.fetchImpl,
		callbacks: collector.callbacks
	})
	collector.finalize(response)
	yield* queuedEvents
	recordRoundOutput(state, session, response)
	for (const call of response.toolCalls) {
		yield* runSingleCodexToolCall(call, {
			run: state.run,
			provider: state.provider,
			tasks: state.tasks,
			input: session.input
		})
	}
	return response.toolCalls.length > 0
}

async function* runCodexRounds(state: CodexRunState): AsyncGenerator<ResponseStreamEvent, "completed" | "cancelled"> {
	const session: CodexSession = {
		auth: await resolveCodexCredential(state.run.credential, state.fetchImpl),
		instructions: loadCodexInstructions(state.model),
		tools: getNativeCodexTools(),
		input: historyToCodexInput(state.run.history, state.run.virtualEnv.rootDir)
	}
	for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
		if (state.run.abortSignal.aborted) {
			return "cancelled"
		}
		if (!(yield* runOneCodexRound(state, session))) {
			break
		}
	}
	return "completed"
}

async function* streamCodexAdapterResponse(
	run: HarnessRunContext,
	deps: {
		compressBody: boolean
		fetchImpl: typeof fetch
		tasks: BackgroundTaskRegistry
	}
): AsyncGenerator<ResponseStreamEvent> {
	const model = ModelId.parse(run.model ?? MODEL_DEFAULTS.codex[0])
	const provider: ConversationItemProvider = { type: "codex", model, account_id: run.accountId }
	const totalUsage: ResponseUsage = {}
	yield {
		type: "response.created",
		response_id: run.responseId,
		conversation_id: run.conversationId,
		provider: "codex",
		account_id: run.accountId,
		model
	}

	try {
		const status = yield* runCodexRounds({
			run,
			model,
			provider,
			compressBody: deps.compressBody,
			fetchImpl: deps.fetchImpl,
			tasks: deps.tasks,
			totalUsage
		})
		yield { type: "response.completed", response_id: run.responseId, status, usage: totalUsage }
	} catch (error) {
		yield formatResponseErrorEvent(run, totalUsage, error)
	}
}

/**
 * Creates a `HarnessAdapter` emulating OpenAI Codex CLI over Responses-API events.
 *
 * Bridges Cantos's provider-agnostic `ConversationItem` stream to the Codex
 * Responses API (API-key or ChatGPT OAuth over SSE), carrying forward
 * `x-codex-turn-state` and executing native tools until completion or cap.
 */
function createCodexHarnessAdapter(options: CodexHarnessAdapterOptions = {}): HarnessAdapter {
	const deps = {
		compressBody: options.compressBody === true,
		fetchImpl: options.fetchImpl ?? fetch,
		tasks: new BackgroundTaskRegistry()
	}
	return {
		id: "codex",
		streamResponse: (ctx) => streamCodexAdapterResponse(ctx, deps)
	}
}

export { createCodexHarnessAdapter }
