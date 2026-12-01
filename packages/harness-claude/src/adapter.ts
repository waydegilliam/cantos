import { resolveClaudeCredential } from "#/client/auth.ts"
import {
	type ClaudeMessage,
	type ClaudeStreamCallbacks,
	type ClaudeToolResultBlock,
	type ClaudeToolUseBlock,
	streamClaudeMessage
} from "#/client/messages.ts"
import { historyToClaudeMessages } from "#/history.ts"
import { buildClaudeSystemBlocks } from "#/prompts.ts"
import { executeClaudeTool, getNativeClaudeTools } from "#/tools/registry.ts"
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

const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"
const DEFAULT_MAX_TOKENS = 128_000
const MAX_TOOL_ROUNDS = 48

interface ClaudeHarnessAdapterOptions {
	defaultModel?: string
	maxTokens?: number
	toolNames?: readonly string[]
	extraInstructions?: string
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function effortForThinkingLevel(level: ModelThinkingLevel | undefined): "low" | "medium" | "high" | "max" {
	return level === "low" || level === "medium" || level === "high" || level === "max" ? level : "medium"
}

function addUsage(total: ResponseUsage, next: ResponseUsage): void {
	if (next.input_tokens !== undefined) {
		total.input_tokens = (total.input_tokens ?? 0) + next.input_tokens
	}
	if (next.output_tokens !== undefined) {
		total.output_tokens = (total.output_tokens ?? 0) + next.output_tokens
	}
	if (next.cached_tokens !== undefined) {
		total.cached_tokens = (total.cached_tokens ?? 0) + next.cached_tokens
	}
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

function makeReasoningItem(
	id: string,
	summary: string,
	opts: { provider: ConversationItemProvider; signature?: string }
): ConversationItem {
	return {
		id,
		type: "reasoning",
		summary,
		signature: opts.signature,
		provider: opts.provider,
		created_at: Date.now()
	}
}

function createStreamCallbacks(
	queuedEvents: ResponseStreamEvent[],
	provider: ConversationItemProvider
): ClaudeStreamCallbacks {
	const blockItemIds = new Map<number, string>()
	const emit = (idx: number, fn: (itemId: string) => ResponseStreamEvent) => {
		const itemId = blockItemIds.get(idx)
		if (itemId !== undefined) {
			queuedEvents.push(fn(itemId))
		}
	}
	const startBlock = (idx: number, item: ConversationItem) => {
		blockItemIds.set(idx, item.id)
		queuedEvents.push({ type: "response.output_item.added", item })
	}
	return {
		onTextStart: (idx) => startBlock(idx, makeTextItem(`item_${randomUUID()}`, "", provider)),
		onTextDelta: (idx, delta) => emit(idx, (id) => ({ type: "response.output_text.delta", item_id: id, delta })),
		onTextEnd: (idx, text) =>
			emit(idx, (id) => ({ type: "response.output_item.done", item: makeTextItem(id, text, provider) })),
		onThinkingStart: (idx) => startBlock(idx, makeReasoningItem(`item_${randomUUID()}`, "", { provider })),
		onThinkingDelta: (idx, delta) =>
			emit(idx, (id) => ({ type: "response.reasoning_summary_text.delta", item_id: id, delta })),
		onThinkingEnd: (idx, summary, signature) =>
			emit(idx, (id) => ({
				type: "response.output_item.done",
				item: makeReasoningItem(id, summary, { provider, signature })
			}))
	}
}

async function* runSingleToolCall(
	call: ClaudeToolUseBlock,
	ctx: { run: HarnessRunContext; provider: ConversationItemProvider; tasks: BackgroundTaskRegistry }
): AsyncGenerator<ResponseStreamEvent, ClaudeToolResultBlock> {
	const callItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call",
		call_id: call.id,
		name: call.name,
		arguments: JSON.stringify(call.input),
		provider: ctx.provider,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: callItem }
	yield { type: "response.output_item.done", item: callItem }
	const startedAt = Date.now()
	const result = await executeClaudeTool({ name: call.name, input: call.input }, ctx.run.virtualEnv, ctx.tasks)
	const outputItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "function_call_output",
		call_id: call.id,
		output: result.output,
		is_error: result.isError,
		duration_ms: Date.now() - startedAt,
		created_at: Date.now()
	}
	yield { type: "response.output_item.added", item: outputItem }
	yield { type: "response.output_item.done", item: outputItem }
	return { type: "tool_result", tool_use_id: call.id, content: result.output, is_error: result.isError }
}

interface ClaudeRunState {
	run: HarnessRunContext
	model: ModelId
	provider: ConversationItemProvider
	maxTokens: number
	adapterOptions: ClaudeHarnessAdapterOptions
	fetchImpl: typeof fetch
	tasks: BackgroundTaskRegistry
	totalUsage: ResponseUsage
}

interface ClaudeSession {
	auth: Awaited<ReturnType<typeof resolveClaudeCredential>>
	system: ReturnType<typeof buildClaudeSystemBlocks>
	tools: ReturnType<typeof getNativeClaudeTools>
	messages: ClaudeMessage[]
}

async function* executeToolUses(
	toolUses: readonly ClaudeToolUseBlock[],
	ctx: { run: HarnessRunContext; provider: ConversationItemProvider; tasks: BackgroundTaskRegistry }
): AsyncGenerator<ResponseStreamEvent, ClaudeToolResultBlock[]> {
	const resultBlocks: ClaudeToolResultBlock[] = []
	for (const call of toolUses) {
		resultBlocks.push(yield* runSingleToolCall(call, ctx))
	}
	return resultBlocks
}

async function* runOneClaudeRound(
	state: ClaudeRunState,
	session: ClaudeSession
): AsyncGenerator<ResponseStreamEvent, boolean> {
	const queuedEvents: ResponseStreamEvent[] = []
	const response = await streamClaudeMessage({
		auth: session.auth,
		sessionId: state.run.conversationId,
		model: state.model,
		maxTokens: state.maxTokens,
		system: session.system,
		messages: session.messages,
		tools: session.tools,
		effort: effortForThinkingLevel(state.run.thinking),
		disableThinking: state.run.thinking === "none",
		signal: state.run.abortSignal,
		retry: state.adapterOptions.retry,
		fetchImpl: state.fetchImpl,
		callbacks: createStreamCallbacks(queuedEvents, state.provider)
	})
	yield* queuedEvents
	addUsage(state.totalUsage, response.usage)
	session.messages.push({ role: "assistant", content: response.content })

	const toolUses = response.content.filter((block): block is ClaudeToolUseBlock => block.type === "tool_use")
	if (toolUses.length === 0) {
		return false
	}
	session.messages.push({
		role: "user",
		content: yield* executeToolUses(toolUses, { run: state.run, provider: state.provider, tasks: state.tasks })
	})
	return true
}

async function* runClaudeRounds(state: ClaudeRunState): AsyncGenerator<ResponseStreamEvent, "completed" | "cancelled"> {
	const session: ClaudeSession = {
		auth: await resolveClaudeCredential(state.run.credential, state.fetchImpl),
		system: buildClaudeSystemBlocks({
			workspaceDir: state.run.virtualEnv.rootDir,
			extraInstructions: state.adapterOptions.extraInstructions
		}),
		tools: getNativeClaudeTools(state.adapterOptions.toolNames),
		messages: historyToClaudeMessages(state.run.history)
	}
	for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
		if (state.run.abortSignal.aborted) {
			return "cancelled"
		}
		if (!(yield* runOneClaudeRound(state, session))) {
			break
		}
	}
	return "completed"
}

function formatErrorEvent(run: HarnessRunContext, totalUsage: ResponseUsage, error: unknown): ResponseStreamEvent {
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

async function* streamClaudeResponse(
	run: HarnessRunContext,
	deps: {
		defaultModel: string
		maxTokens: number
		options: ClaudeHarnessAdapterOptions
		fetchImpl: typeof fetch
		tasks: BackgroundTaskRegistry
	}
): AsyncGenerator<ResponseStreamEvent> {
	const model = ModelId.parse(run.model ?? deps.defaultModel)
	const provider: ConversationItemProvider = { type: "claude", model, account_id: run.accountId }
	const totalUsage: ResponseUsage = {}
	yield {
		type: "response.created",
		response_id: run.responseId,
		conversation_id: run.conversationId,
		provider: "claude",
		account_id: run.accountId,
		model
	}

	try {
		const status = yield* runClaudeRounds({
			run,
			model,
			provider,
			maxTokens: deps.maxTokens,
			adapterOptions: deps.options,
			fetchImpl: deps.fetchImpl,
			tasks: deps.tasks,
			totalUsage
		})
		yield { type: "response.completed", response_id: run.responseId, status, usage: totalUsage }
	} catch (error) {
		yield formatErrorEvent(run, totalUsage, error)
	}
}

/** Creates a HarnessAdapter emulating Claude Code over unified Responses-API items and events. */
function createClaudeHarnessAdapter(options: ClaudeHarnessAdapterOptions = {}): HarnessAdapter {
	const deps = {
		defaultModel: options.defaultModel ?? DEFAULT_CLAUDE_MODEL,
		maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
		options,
		fetchImpl: options.fetchImpl ?? fetch,
		tasks: new BackgroundTaskRegistry()
	}
	return {
		id: "claude",
		streamResponse: (ctx) => streamClaudeResponse(ctx, deps)
	}
}

export { historyToClaudeMessages } from "#/history.ts"
export { createClaudeHarnessAdapter }
export type { ClaudeHarnessAdapterOptions }
