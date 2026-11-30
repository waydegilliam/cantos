import { randomUUID } from "node:crypto"

import type { HarnessAdapter, ThinkingLevel, TurnExecutionContext, TurnStreamEvent, TurnUsage } from "@cantos/core"
import {
	BackgroundTaskRegistry,
	extractRequestText,
	InMemorySessionStore,
	promoteToolKind,
	type NativeSessionStore,
	type RetryPolicy,
	RunControlRegistry,
	TurnEventBuilder
} from "@cantos/harness-runtime"

import { ClaudeAuthProvider, type ClaudeAuthConfig } from "#/client/auth.ts"
import {
	type ClaudeContentBlock,
	type ClaudeMessage,
	type ClaudeToolResultBlock,
	type ClaudeToolUseBlock,
	streamClaudeMessage
} from "#/client/messages.ts"
import { buildClaudeSystemBlocks, loadCompactPrompt } from "#/prompts.ts"
import { executeClaudeTool, getNativeClaudeTools } from "#/tools/registry.ts"

const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"
const DEFAULT_MAX_TOKENS = 16_384
const DEFAULT_COMPACT_THRESHOLD_TOKENS = 160_000
const MAX_TOOL_ROUNDS = 48

interface ClaudeSessionState {
	sessionId: string
	model: string
	messages: ClaudeMessage[]
}

interface ClaudeHarnessAdapterOptions {
	auth?: ClaudeAuthConfig
	defaultModel?: string
	maxTokens?: number
	compactThresholdTokens?: number
	toolNames?: readonly string[]
	extraInstructions?: string
	sessionStore?: NativeSessionStore<ClaudeSessionState>
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function thinkingBudgetForLevel(level: ThinkingLevel | undefined): number | undefined {
	if (level === undefined || level === "none") {
		return undefined
	}
	if (level === "low") {
		return 2048
	}
	if (level === "medium") {
		return 8192
	}
	if (level === "high") {
		return 16_384
	}
	return 32_768
}

function addUsage(total: TurnUsage, next: TurnUsage): void {
	if (next.inputTokens !== undefined) {
		total.inputTokens = (total.inputTokens ?? 0) + next.inputTokens
	}
	if (next.outputTokens !== undefined) {
		total.outputTokens = (total.outputTokens ?? 0) + next.outputTokens
	}
	if (next.cacheReadTokens !== undefined) {
		total.cacheReadTokens = (total.cacheReadTokens ?? 0) + next.cacheReadTokens
	}
	if (next.cacheWriteTokens !== undefined) {
		total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + next.cacheWriteTokens
	}
}

function buildUserText(ctx: TurnExecutionContext): string {
	const base = extractRequestText(ctx.request)
	if (ctx.handoffContext !== undefined && ctx.handoffContext.length > 0) {
		return `${ctx.handoffContext}\n\n${base}`
	}
	return base
}

/** Creates a HarnessAdapter emulating Claude Code natively in TypeScript. */
function createClaudeHarnessAdapter(options: ClaudeHarnessAdapterOptions = {}): HarnessAdapter {
	const authProvider = new ClaudeAuthProvider({
		...options.auth,
		fetchImpl: options.fetchImpl ?? options.auth?.fetchImpl
	})
	const sessionStore = options.sessionStore ?? new InMemorySessionStore<ClaudeSessionState>()
	const controls = new RunControlRegistry()
	const tasks = new BackgroundTaskRegistry()
	const defaultModel = options.defaultModel ?? DEFAULT_CLAUDE_MODEL
	const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
	const compactThreshold = options.compactThresholdTokens ?? DEFAULT_COMPACT_THRESHOLD_TOKENS

	return {
		id: "claude",

		async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
			const signal = controls.register(ctx.runId, ctx.abortSignal)
			const emitter = new TurnEventBuilder(ctx.turnId)
			const model = ctx.modelId ?? defaultModel
			const sessionId = ctx.nativeSessionId ?? randomUUID()
			const totalUsage: TurnUsage = {}

			try {
				const existing = await sessionStore.load(sessionId)
				const state: ClaudeSessionState = existing ?? { sessionId, model, messages: [] }
				if (existing === undefined) {
					yield emitter.sessionBound("claude", sessionId, model)
				}

				const userText = buildUserText(ctx)
				state.messages.push({ role: "user", content: [{ type: "text", text: userText }] })

				const system = buildClaudeSystemBlocks({
					workspaceDir: ctx.virtualEnv.rootDir,
					extraInstructions: options.extraInstructions
				})
				const tools = getNativeClaudeTools(options.toolNames)
				const thinkingBudget = thinkingBudgetForLevel(ctx.thinking)
				const auth = await authProvider.resolve(model)

				for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
					if (signal.aborted) {
						yield emitter.finish("interrupted", { usage: totalUsage })
						return
					}

					const queuedEvents: TurnStreamEvent[] = []
					const blockIndices = new Map<number, number>()

					const response = await streamClaudeMessage({
						auth,
						sessionId,
						model,
						maxTokens,
						system,
						messages: state.messages,
						tools,
						thinkingBudget,
						signal,
						retry: options.retry,
						fetchImpl: options.fetchImpl,
						callbacks: {
							onTextStart(idx) {
								const opened = emitter.openPart({
									partKind: "text",
									partKey: `r${round}_t${idx}`,
									content: ""
								})
								blockIndices.set(idx, opened.index)
								queuedEvents.push(opened.event)
							},
							onTextDelta(idx, text) {
								const partIndex = blockIndices.get(idx)
								if (partIndex !== undefined) {
									queuedEvents.push(emitter.delta(partIndex, { deltaKind: "text", text }))
								}
							},
							onTextEnd(idx, fullText) {
								const partIndex = blockIndices.get(idx)
								if (partIndex !== undefined) {
									queuedEvents.push(
										emitter.closePart(partIndex, {
											partKind: "text",
											partKey: `r${round}_t${idx}`,
											content: fullText
										})
									)
								}
							},
							onThinkingStart(idx) {
								const opened = emitter.openPart({
									partKind: "thinking",
									partKey: `r${round}_k${idx}`,
									content: "",
									harnessId: "claude"
								})
								blockIndices.set(idx, opened.index)
								queuedEvents.push(opened.event)
							},
							onThinkingDelta(idx, text) {
								const partIndex = blockIndices.get(idx)
								if (partIndex !== undefined) {
									queuedEvents.push(emitter.delta(partIndex, { deltaKind: "thinking", text }))
								}
							},
							onThinkingEnd(idx, fullThinking, signature) {
								const partIndex = blockIndices.get(idx)
								if (partIndex !== undefined) {
									queuedEvents.push(
										emitter.closePart(partIndex, {
											partKind: "thinking",
											partKey: `r${round}_k${idx}`,
											content: fullThinking,
											signature,
											harnessId: "claude"
										})
									)
								}
							}
						}
					})

					for (const event of queuedEvents) {
						yield event
					}
					addUsage(totalUsage, response.usage)
					state.messages.push({ role: "assistant", content: response.content })

					const toolUses = response.content.filter(
						(block): block is ClaudeToolUseBlock => block.type === "tool_use"
					)
					if (toolUses.length === 0) {
						const steers = controls.drainSteers(ctx.runId)
						if (steers.length > 0) {
							const steerText = steers.map((req) => extractRequestText(req)).join("\n\n")
							state.messages.push({ role: "user", content: [{ type: "text", text: steerText }] })
							continue
						}
						break
					}

					const resultBlocks: ClaudeToolResultBlock[] = []
					for (const call of toolUses) {
						const callEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-call",
							partKey: `call_${call.id}`,
							callId: call.id,
							toolKind: promoteToolKind(call.name, call.input),
							rawName: call.name,
							rawArgs: call.input
						})
						yield callEvents[0]
						yield callEvents[1]

						const startedAt = Date.now()
						const result = await executeClaudeTool(call.name, call.input, ctx.virtualEnv, tasks)
						const durationMs = Date.now() - startedAt

						const returnEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-return",
							partKey: `ret_${call.id}`,
							callId: call.id,
							content: result.output,
							isError: result.isError,
							durationMs
						})
						yield returnEvents[0]
						yield returnEvents[1]

						resultBlocks.push({
							type: "tool_result",
							tool_use_id: call.id,
							content: result.output,
							is_error: result.isError
						})
					}

					const nextUserBlocks: ClaudeContentBlock[] = [...resultBlocks]
					const steers = controls.drainSteers(ctx.runId)
					for (const steerReq of steers) {
						nextUserBlocks.push({ type: "text", text: extractRequestText(steerReq) })
					}
					state.messages.push({ role: "user", content: nextUserBlocks })

					if ((response.usage.inputTokens ?? 0) >= compactThreshold) {
						const summaryResult = await streamClaudeMessage({
							auth,
							sessionId,
							model,
							maxTokens: 4096,
							system,
							messages: [
								...state.messages,
								{ role: "user", content: [{ type: "text", text: loadCompactPrompt() }] }
							],
							tools: [],
							signal,
							retry: options.retry,
							fetchImpl: options.fetchImpl
						})
						const summaryText = summaryResult.content
							.filter((block): block is { type: "text"; text: string } => block.type === "text")
							.map((block) => block.text)
							.join("\n")
						state.messages = [
							{ role: "user", content: [{ type: "text", text: `<summary>\n${summaryText}\n</summary>` }] }
						]
					}
				}

				await sessionStore.save(sessionId, state)
				const pending = tasks.pendingCounts()
				yield emitter.finish("complete", {
					usage: totalUsage,
					pendingWork: pending.backgroundTasks > 0 || pending.scheduledWakeups > 0 ? pending : undefined
				})
			} catch (error) {
				if (signal.aborted) {
					yield emitter.finish("interrupted", { usage: totalUsage })
				} else {
					const message = error instanceof Error ? error.message : String(error)
					yield emitter.finish("failed", { usage: totalUsage, errorMessage: message })
				}
			} finally {
				controls.unregister(ctx.runId)
			}
		},

		steer(runId, prompt) {
			controls.steer(runId, prompt)
			return Promise.resolve()
		},

		interrupt(runId) {
			controls.interrupt(runId)
			return Promise.resolve()
		}
	}
}

export { createClaudeHarnessAdapter }
export type { ClaudeHarnessAdapterOptions, ClaudeSessionState }
