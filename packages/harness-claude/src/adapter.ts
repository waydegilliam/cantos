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

interface ClaudeHarnessAdapterOptions {
	fetchImpl?: typeof fetch
}

function effortForThinkingLevel(level: ModelThinkingLevel | undefined): "low" | "medium" | "high" | "max" {
	return level === "low" || level === "medium" || level === "high" || level === "max" ? level : "medium"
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
		onTextStart: (idx) => startBlock(idx, makeAssistantMessageItem(`item_${randomUUID()}`, "", provider)),
		onTextDelta: (idx, delta) => emit(idx, (id) => ({ type: "response.output_text.delta", item_id: id, delta })),
		onTextEnd: (idx, text) =>
			emit(idx, (id) => ({
				type: "response.output_item.done",
				item: makeAssistantMessageItem(id, text, provider)
			})),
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
	const result = yield* emitToolCallExecution(
		{ callId: call.id, name: call.name, arguments: JSON.stringify(call.input) },
		ctx.provider,
		() => executeClaudeTool({ name: call.name, input: call.input }, ctx.run.virtualEnv, ctx.tasks)
	)
	return { type: "tool_result", tool_use_id: call.id, content: result.output, is_error: result.isError }
}

interface ClaudeRunState {
	run: HarnessRunContext
	model: ModelId
	provider: ConversationItemProvider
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
		system: session.system,
		messages: session.messages,
		tools: session.tools,
		effort: effortForThinkingLevel(state.run.thinking),
		disableThinking: state.run.thinking === "none",
		signal: state.run.abortSignal,
		fetchImpl: state.fetchImpl,
		callbacks: createStreamCallbacks(queuedEvents, state.provider)
	})
	yield* queuedEvents
	addResponseUsage(state.totalUsage, response.usage)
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
		system: buildClaudeSystemBlocks(state.run.virtualEnv.rootDir),
		tools: getNativeClaudeTools(),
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

async function* streamClaudeResponse(
	run: HarnessRunContext,
	deps: {
		fetchImpl: typeof fetch
		tasks: BackgroundTaskRegistry
	}
): AsyncGenerator<ResponseStreamEvent> {
	const model = ModelId.parse(run.model ?? MODEL_DEFAULTS.claude[0])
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
 * Creates a `HarnessAdapter` emulating Claude Code over Responses-API events.
 *
 * Bridges Cantos's provider-agnostic `ConversationItem` stream to Anthropic's
 * Messages API (both API-key and subscription OAuth modes), executing native
 * tool rounds against `HarnessRunContext.virtualEnv` until completion or cap.
 */
function createClaudeHarnessAdapter(options: ClaudeHarnessAdapterOptions = {}): HarnessAdapter {
	const deps = {
		fetchImpl: options.fetchImpl ?? fetch,
		tasks: new BackgroundTaskRegistry()
	}
	return {
		id: "claude",
		streamResponse: (ctx) => streamClaudeResponse(ctx, deps)
	}
}

export { createClaudeHarnessAdapter }
