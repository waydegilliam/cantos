import { resolveCodexCredential } from "#/client/auth.ts"
import {
	type CodexInputItem,
	type CodexResponseResult,
	type CodexStreamCallbacks,
	type CodexToolCall,
	streamCodexResponse
} from "#/client/responses.ts"
import { addCodexUsage, historyToCodexInput, pushCodexToolInput, pushCodexToolOutput } from "#/history.ts"
import { loadCodexInstructions } from "#/prompts.ts"
import { executeCodexTool, getNativeCodexTools } from "#/tools/registry.ts"
import { randomUUID } from "node:crypto"

import {
	type ConversationItem,
	type ConversationItemProvider,
	type HarnessAdapter,
	type HarnessRunContext,
	ModelId,
	type ModelThinkingLevel,
	type ResponseStreamEvent,
	type ResponseUsage
} from "@cantos/core"
import { BackgroundTaskRegistry, type RetryPolicy } from "@cantos/harness-runtime"

const DEFAULT_CODEX_MODEL = "gpt-6.2-sol"
const MAX_TOOL_ROUNDS = 48

interface CodexHarnessAdapterOptions {
	transport?: "http" | "websocket"
	compressBody?: boolean
	defaultModel?: string
	agentsMd?: string
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function mapReasoningEffort(level: ModelThinkingLevel | undefined): string | undefined {
	if (level === undefined || level === "none") {
		return undefined
	}
	return level === "max" ? "xhigh" : level
}

function makeTextItem(id: string, text: string, provider: ConversationItemProvider): ConversationItem {
	return {
		id,
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text }],
		provider,
		created_at: Date.now()
	}
}

function makeReasoningItem(id: string, summary: string, provider: ConversationItemProvider): ConversationItem {
	return { id, type: "reasoning", summary, provider, created_at: Date.now() }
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
						item: makeReasoningItem(ids.reasoning, "", provider)
					})
				}
				queuedEvents.push({ type: "response.reasoning_summary_text.delta", item_id: ids.reasoning, delta })
			},
			onTextDelta(delta) {
				if (ids.text === undefined) {
					ids.text = `item_${randomUUID()}`
					queuedEvents.push({
						type: "response.output_item.added",
						item: makeTextItem(ids.text, "", provider)
					})
				}
				queuedEvents.push({ type: "response.output_text.delta", item_id: ids.text, delta })
			}
		},
		finalize({ reasoningText, outputText }) {
			if (ids.reasoning !== undefined) {
				queuedEvents.push({
					type: "response.output_item.done",
					item: makeReasoningItem(ids.reasoning, reasoningText, provider)
				})
			}
			if (ids.text !== undefined) {
				queuedEvents.push({
					type: "response.output_item.done",
					item: makeTextItem(ids.text, outputText, provider)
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
	const callItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call",
		call_id: call.callId,
		name: call.name,
		arguments: call.rawInput,
		is_custom: call.kind === "custom",
		provider: ctx.provider,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: callItem }
	yield { type: "response.output_item.done", item: callItem }

	const startedAt = Date.now()
	const result = await executeCodexTool({ name: call.name, rawInput: call.rawInput }, ctx.run.virtualEnv, ctx.tasks)
	const outputItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call_output",
		call_id: call.callId,
		output: result.output,
		is_error: result.isError,
		duration_ms: Date.now() - startedAt,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: outputItem }
	yield { type: "response.output_item.done", item: outputItem }
	pushCodexToolOutput(ctx.input, call, result.output)
}

interface CodexRunState {
	run: HarnessRunContext
	model: ModelId
	provider: ConversationItemProvider
	options: CodexHarnessAdapterOptions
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
	addCodexUsage(state.totalUsage, response.usage)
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
		transport: state.options.transport,
		compressBody: state.options.compressBody,
		sessionId: state.run.conversationId,
		threadId: state.run.conversationId,
		turnState: session.turnState,
		model: state.model,
		instructions: session.instructions,
		input: session.input,
		tools: session.tools,
		reasoningEffort: mapReasoningEffort(state.run.thinking),
		signal: state.run.abortSignal,
		retry: state.options.retry,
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
		input: historyToCodexInput(state.run.history, state.run.virtualEnv.rootDir, state.options.agentsMd)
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

function formatCodexError(run: HarnessRunContext, totalUsage: ResponseUsage, error: unknown): ResponseStreamEvent {
	if (run.abortSignal.aborted) {
		return { type: "response.completed", response_id: run.responseId, status: "cancelled", usage: totalUsage }
	}
	const message = error instanceof Error ? error.message : String(error)
	return {
		type: "response.completed",
		response_id: run.responseId,
		status: "failed",
		usage: totalUsage,
		error: message
	}
}

async function* streamCodexAdapterResponse(
	run: HarnessRunContext,
	deps: {
		defaultModel: string
		options: CodexHarnessAdapterOptions
		fetchImpl: typeof fetch
		tasks: BackgroundTaskRegistry
	}
): AsyncGenerator<ResponseStreamEvent> {
	const model = ModelId.parse(run.model ?? deps.defaultModel)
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
			options: deps.options,
			fetchImpl: deps.fetchImpl,
			tasks: deps.tasks,
			totalUsage
		})
		yield { type: "response.completed", response_id: run.responseId, status, usage: totalUsage }
	} catch (error) {
		yield formatCodexError(run, totalUsage, error)
	}
}

/** Creates a HarnessAdapter emulating OpenAI Codex CLI over unified Responses-API items and events. */
function createCodexHarnessAdapter(options: CodexHarnessAdapterOptions = {}): HarnessAdapter {
	const deps = {
		defaultModel: options.defaultModel ?? DEFAULT_CODEX_MODEL,
		options,
		fetchImpl: options.fetchImpl ?? fetch,
		tasks: new BackgroundTaskRegistry()
	}
	return {
		id: "codex",
		streamResponse: (ctx) => streamCodexAdapterResponse(ctx, deps)
	}
}

export { historyToCodexInput } from "#/history.ts"
export { createCodexHarnessAdapter }
export type { CodexHarnessAdapterOptions }
