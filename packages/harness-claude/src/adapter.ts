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
	type ResponseStreamEvent,
	type ResponseUsage
} from "@cantos/core"
import {
	addResponseUsage,
	BackgroundTaskRegistry,
	emitToolCallExecution,
	formatResponseErrorEvent
} from "@cantos/harness-runtime"

const MAX_TOOL_ROUNDS = 48

interface ClaudeHarnessAdapterOptions {
	fetchImpl?: typeof fetch
}

function createStreamCallbacks(
	queuedEvents: ResponseStreamEvent[],
	provider: ConversationItemProvider
): ClaudeStreamCallbacks {
	const blockItems = new Map<number, ConversationItem>()
	const startBlock = (idx: number, item: ConversationItem) => {
		blockItems.set(idx, item)
		queuedEvents.push({ type: "response.output_item.added", item })
	}
	return {
		onTextStart: (idx) =>
			startBlock(idx, {
				id: `item_${randomUUID()}`,
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "" }],
				provider,
				created_at: Date.now()
			}),
		onTextDelta: (idx, delta) => {
			const item = blockItems.get(idx)
			if (item !== undefined) {
				queuedEvents.push({ type: "response.output_text.delta", item_id: item.id, delta })
			}
		},
		onTextEnd: (idx, text) => {
			const item = blockItems.get(idx)
			if (item?.type === "message") {
				queuedEvents.push({
					type: "response.output_item.done",
					item: { ...item, content: [{ type: "output_text", text }] }
				})
			}
		},
		onThinkingStart: (idx) =>
			startBlock(idx, {
				id: `item_${randomUUID()}`,
				type: "reasoning",
				summary: "",
				provider,
				created_at: Date.now()
			}),
		onThinkingDelta: (idx, delta) => {
			const item = blockItems.get(idx)
			if (item !== undefined) {
				queuedEvents.push({ type: "response.reasoning_summary_text.delta", item_id: item.id, delta })
			}
		},
		onThinkingEnd: (idx, summary, signature) => {
			const item = blockItems.get(idx)
			if (item?.type === "reasoning") {
				queuedEvents.push({
					type: "response.output_item.done",
					item: { ...item, summary, ...(signature === undefined ? {} : { signature }) }
				})
			}
		}
	}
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

async function* runOneClaudeRound(
	state: ClaudeRunState,
	session: ClaudeSession
): AsyncGenerator<ResponseStreamEvent, boolean> {
	const queuedEvents: ResponseStreamEvent[] = []
	const { thinking } = state.run
	const effort =
		thinking === "low" || thinking === "medium" || thinking === "high" || thinking === "max" ? thinking : "medium"
	const response = await streamClaudeMessage({
		auth: session.auth,
		sessionId: state.run.conversationId,
		model: state.model,
		system: session.system,
		messages: session.messages,
		tools: session.tools,
		effort,
		disableThinking: thinking === "none",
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
	const resultBlocks: ClaudeToolResultBlock[] = []
	for (const call of toolUses) {
		const result = yield* emitToolCallExecution(
			{ callId: call.id, name: call.name, arguments: JSON.stringify(call.input) },
			state.provider,
			() => executeClaudeTool({ name: call.name, input: call.input }, state.run.virtualEnv, state.tasks)
		)
		resultBlocks.push({
			type: "tool_result",
			tool_use_id: call.id,
			content: result.output,
			is_error: result.isError
		})
	}
	session.messages.push({ role: "user", content: resultBlocks })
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
