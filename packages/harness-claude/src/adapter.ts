import { resolveClaudeCredential, type ResolvedClaudeAuth } from "#/client/auth.ts"
import type { ClaudeStreamEvent } from "#/client/messages-stream.ts"
import {
	type ClaudeContentBlock,
	type ClaudeEffort,
	type ClaudeMessage,
	type ClaudeMessageResult,
	type ClaudeToolDefinition,
	type ClaudeToolResultBlock,
	type ClaudeToolUseBlock,
	streamClaudeMessage
} from "#/client/messages.ts"
import type { SystemBlock } from "#/client/subscription-wire.ts"
import {
	buildClaudeEnvironmentMessage,
	buildGitStatusReminder,
	formatWorkingDirectoryUpdate,
	USER_UPDATE_NUDGE
} from "#/environment.ts"
import { historyToClaudeMessages } from "#/history.ts"
import { buildClaudeSystemBlocks } from "#/prompts.ts"
import {
	type ClaudeToolSessionState,
	consumeWorkingDirectoryUpdate,
	createClaudeToolSession,
	executeClaudeTool,
	getNativeClaudeTools
} from "#/tools/registry.ts"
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
import { addResponseUsage, BackgroundTaskRegistry, formatResponseErrorEvent } from "@cantos/harness-runtime"

const MAX_TOOL_ROUNDS = 48
const SILENT_TOOL_ROUND_NUDGE_INTERVAL = 5

interface ClaudeHarnessAdapterOptions {
	fetchImpl?: typeof fetch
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
	auth: ResolvedClaudeAuth
	system: readonly SystemBlock[]
	tools: ClaudeToolDefinition[]
	messages: ClaudeMessage[]
	toolSession: ClaudeToolSessionState
	effort: ClaudeEffort
	silentToolRounds: number
}

function resolveClaudeEffort(thinking: HarnessRunContext["thinking"]): ClaudeEffort {
	return thinking === undefined || thinking === "none" ? "medium" : thinking
}

function normalizeToolUseDefaults(blocks: readonly ClaudeContentBlock[]): ClaudeContentBlock[] {
	return blocks.map((block) => {
		if (block.type === "tool_use" && block.name === "Edit" && !Object.hasOwn(block.input, "replace_all")) {
			return { ...block, input: { replace_all: false, ...block.input } }
		}
		return block
	})
}

function buildToolResultBlock(
	call: ClaudeToolUseBlock,
	result: { output: string; isError: boolean }
): ClaudeToolResultBlock {
	const includeIsError = result.isError || call.name === "Bash"
	return {
		type: "tool_result",
		tool_use_id: call.id,
		content: result.output,
		...(includeIsError ? { is_error: result.isError } : {})
	}
}

interface InitialContextOptions {
	gitReminder?: string
	envText: string
	effort: ClaudeEffort
}

function attachInitialContextMessages(messages: ClaudeMessage[], opts: InitialContextOptions): void {
	const firstUserIdx = messages.findIndex((msg) => msg.role === "user")
	const envMessage: ClaudeMessage = {
		role: "system",
		content: [{ type: "text", text: opts.envText }],
		output_config: { effort: opts.effort }
	}
	if (firstUserIdx === -1) {
		messages.push(envMessage)
		return
	}
	const firstUser = messages[firstUserIdx]
	if (firstUser !== undefined && opts.gitReminder !== undefined) {
		firstUser.content.unshift({ type: "text", text: opts.gitReminder })
	}
	messages.splice(firstUserIdx + 1, 0, envMessage)
}

function translateStreamEvent(
	event: ClaudeStreamEvent,
	blockItems: Map<number, ConversationItem>,
	provider: ConversationItemProvider
): ResponseStreamEvent[] {
	if (event.type === "text_start") {
		const item: ConversationItem = {
			id: `item_${randomUUID()}`,
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "" }],
			provider,
			created_at: Date.now()
		}
		blockItems.set(event.index, item)
		return [{ type: "response.output_item.added", item }]
	}
	if (event.type === "text_delta") {
		const item = blockItems.get(event.index)
		return item === undefined ? [] : [{ type: "response.output_text.delta", item_id: item.id, delta: event.delta }]
	}
	if (event.type === "text_end") {
		const item = blockItems.get(event.index)
		return item?.type === "message"
			? [
					{
						type: "response.output_item.done",
						item: { ...item, content: [{ type: "output_text", text: event.text }] }
					}
				]
			: []
	}
	if (event.type === "thinking_start") {
		const item: ConversationItem = {
			id: `item_${randomUUID()}`,
			type: "reasoning",
			summary: "",
			provider,
			created_at: Date.now()
		}
		blockItems.set(event.index, item)
		return [{ type: "response.output_item.added", item }]
	}
	if (event.type === "thinking_delta") {
		const item = blockItems.get(event.index)
		return item === undefined
			? []
			: [{ type: "response.reasoning_summary_text.delta", item_id: item.id, delta: event.delta }]
	}
	if (event.type === "thinking_end") {
		const item = blockItems.get(event.index)
		return item?.type === "reasoning"
			? [
					{
						type: "response.output_item.done",
						item: {
							...item,
							summary: event.thinking,
							...(event.signature === undefined ? {} : { signature: event.signature })
						}
					}
				]
			: []
	}
	const redactedItem: ConversationItem = {
		id: `item_${randomUUID()}`,
		type: "reasoning",
		summary: "",
		redacted_data: event.data,
		provider,
		created_at: Date.now()
	}
	return [
		{ type: "response.output_item.added", item: redactedItem },
		{ type: "response.output_item.done", item: redactedItem }
	]
}

async function* emitClaudeStream(
	stream: AsyncGenerator<ClaudeStreamEvent, ClaudeMessageResult>,
	provider: ConversationItemProvider
): AsyncGenerator<ResponseStreamEvent, ClaudeMessageResult> {
	const blockItems = new Map<number, ConversationItem>()
	for (;;) {
		const step = await stream.next()
		if (step.done === true) {
			return step.value
		}
		yield* translateStreamEvent(step.value, blockItems, provider)
	}
}

async function* runOneClaudeRound(
	state: ClaudeRunState,
	session: ClaudeSession
): AsyncGenerator<ResponseStreamEvent, boolean> {
	const response = yield* emitClaudeStream(
		streamClaudeMessage({
			auth: session.auth,
			sessionId: state.run.conversationId,
			model: state.model,
			system: session.system,
			messages: session.messages,
			tools: session.tools,
			effort: session.effort,
			disableThinking: state.run.thinking === "none",
			signal: state.run.abortSignal,
			fetchImpl: state.fetchImpl
		}),
		state.provider
	)
	addResponseUsage(state.totalUsage, response.usage)
	const normalizedContent = normalizeToolUseDefaults(response.content)
	session.messages.push({ role: "assistant", content: normalizedContent })

	const toolUses = normalizedContent.filter((block): block is ClaudeToolUseBlock => block.type === "tool_use")
	if (toolUses.length === 0) {
		return false
	}

	const hasVisibleText = normalizedContent.some((block) => block.type === "text" && block.text.trim().length > 0)
	session.silentToolRounds = hasVisibleText ? 0 : session.silentToolRounds + 1

	// Emit all function_call items from this assistant turn before any function_call_output
	// So persisted history preserves Anthropic's single-assistant-message boundary across turns.
	for (const call of toolUses) {
		const callItem: ConversationItem = {
			id: `item_${randomUUID()}`,
			type: "function_call",
			call_id: call.id,
			name: call.name,
			arguments: JSON.stringify(call.input),
			provider: state.provider,
			created_at: Date.now()
		}
		yield { type: "response.output_item.added", item: callItem }
		yield { type: "response.output_item.done", item: callItem }
	}

	const resultBlocks: ClaudeToolResultBlock[] = []
	for (const call of toolUses) {
		const startedAt = Date.now()
		const result = await executeClaudeTool(
			{ name: call.name, input: call.input },
			{ env: state.run.virtualEnv, tasks: state.tasks, session: session.toolSession }
		)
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
		resultBlocks.push(buildToolResultBlock(call, result))
	}
	session.messages.push({ role: "user", content: resultBlocks })

	const dirUpdate = consumeWorkingDirectoryUpdate(session.toolSession)
	if (dirUpdate !== undefined) {
		session.messages.push({
			role: "system",
			content: [{ type: "text", text: formatWorkingDirectoryUpdate(dirUpdate.prev, dirUpdate.next) }]
		})
	}
	if (session.silentToolRounds > 0 && session.silentToolRounds % SILENT_TOOL_ROUND_NUDGE_INTERVAL === 0) {
		session.messages.push({
			role: "system",
			content: [{ type: "text", text: USER_UPDATE_NUDGE }]
		})
	}
	return true
}

async function* runClaudeRounds(state: ClaudeRunState): AsyncGenerator<ResponseStreamEvent, "completed" | "cancelled"> {
	const effort = resolveClaudeEffort(state.run.thinking)
	const [auth, gitInfo] = await Promise.all([
		resolveClaudeCredential(state.run.credential, state.fetchImpl),
		buildGitStatusReminder(state.run.virtualEnv)
	])
	const messages = historyToClaudeMessages(state.run.history)
	const envText = buildClaudeEnvironmentMessage({
		workspaceDir: state.run.virtualEnv.rootDir,
		isGitRepo: gitInfo.isGitRepo,
		model: state.model
	})
	attachInitialContextMessages(messages, { gitReminder: gitInfo.reminder, envText, effort })

	const session: ClaudeSession = {
		auth,
		system: buildClaudeSystemBlocks(state.model),
		tools: getNativeClaudeTools(state.model),
		messages,
		toolSession: createClaudeToolSession(state.run.virtualEnv.rootDir),
		effort,
		silentToolRounds: 0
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
 * Messages API (both API-key and subscription OAuth modes), streaming live text
 * and thinking deltas while executing native tool rounds against `virtualEnv`.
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
