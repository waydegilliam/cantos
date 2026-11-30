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

import { CodexAuthProvider, type CodexAuthConfig } from "#/client/auth.ts"
import { type CodexInputItem, streamCodexResponse } from "#/client/responses.ts"
import { captureCodexContext, type CodexContextSnapshot, computeCodexContextDelta } from "#/context.ts"
import { loadCodexCompactPrompt, loadCodexInstructions } from "#/prompts.ts"
import { executeCodexTool, getNativeCodexTools } from "#/tools/registry.ts"

const DEFAULT_CODEX_MODEL = "gpt-6.2-sol"
const DEFAULT_COMPACT_THRESHOLD_TOKENS = 200_000
const MAX_TOOL_ROUNDS = 48

interface CodexSessionState {
	sessionId: string
	model: string
	turnState?: string
	contextSnapshot?: CodexContextSnapshot
	items: CodexInputItem[]
}

interface CodexHarnessAdapterOptions {
	auth?: CodexAuthConfig
	transport?: "http" | "websocket"
	compressBody?: boolean
	defaultModel?: string
	agentsMd?: string
	compactThresholdTokens?: number
	sessionStore?: NativeSessionStore<CodexSessionState>
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function mapReasoningEffort(level: ThinkingLevel | undefined): string | undefined {
	if (level === undefined || level === "none") {
		return undefined
	}
	if (level === "max") {
		return "xhigh"
	}
	return level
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
}

function buildUserText(ctx: TurnExecutionContext): string {
	const base = extractRequestText(ctx.request)
	if (ctx.handoffContext !== undefined && ctx.handoffContext.length > 0) {
		return `${ctx.handoffContext}\n\n${base}`
	}
	return base
}

/** Creates a HarnessAdapter emulating OpenAI Codex CLI natively in TypeScript. */
function createCodexHarnessAdapter(options: CodexHarnessAdapterOptions = {}): HarnessAdapter {
	const authProvider = new CodexAuthProvider({
		...options.auth,
		fetchImpl: options.fetchImpl ?? options.auth?.fetchImpl
	})
	const sessionStore = options.sessionStore ?? new InMemorySessionStore<CodexSessionState>()
	const controls = new RunControlRegistry()
	const tasks = new BackgroundTaskRegistry()
	const defaultModel = options.defaultModel ?? DEFAULT_CODEX_MODEL
	const compactThreshold = options.compactThresholdTokens ?? DEFAULT_COMPACT_THRESHOLD_TOKENS

	return {
		id: "codex",

		async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
			const signal = controls.register(ctx.runId, ctx.abortSignal)
			const emitter = new TurnEventBuilder(ctx.turnId)
			const model = ctx.modelId ?? defaultModel
			const sessionId = ctx.nativeSessionId ?? randomUUID()
			const totalUsage: TurnUsage = {}

			try {
				const existing = await sessionStore.load(sessionId)
				const state: CodexSessionState = existing ?? { sessionId, model, items: [] }
				if (existing === undefined) {
					yield emitter.sessionBound("codex", sessionId, model)
				}

				const snapshot = captureCodexContext(ctx.virtualEnv.rootDir, options.agentsMd)
				const contextDelta = computeCodexContextDelta(state.contextSnapshot, snapshot)
				if (contextDelta !== undefined) {
					state.items.push({
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: contextDelta }]
					})
					state.contextSnapshot = snapshot
				}

				state.items.push({
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: buildUserText(ctx) }]
				})

				const instructions = loadCodexInstructions(model)
				const tools = getNativeCodexTools()
				const reasoningEffort = mapReasoningEffort(ctx.thinking)
				const auth = await authProvider.resolve()

				for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
					if (signal.aborted) {
						yield emitter.finish("interrupted", { usage: totalUsage })
						return
					}

					const queuedEvents: TurnStreamEvent[] = []
					let textPartIndex: number | undefined
					let reasoningPartIndex: number | undefined

					const response = await streamCodexResponse({
						auth,
						transport: options.transport,
						compressBody: options.compressBody,
						sessionId,
						threadId: ctx.threadId,
						turnState: state.turnState,
						model,
						instructions,
						input: state.items,
						tools,
						reasoningEffort,
						signal,
						retry: options.retry,
						fetchImpl: options.fetchImpl,
						callbacks: {
							onReasoningDelta(delta) {
								if (reasoningPartIndex === undefined) {
									const opened = emitter.openPart({
										partKind: "thinking",
										partKey: `r${round}_reason`,
										content: "",
										harnessId: "codex"
									})
									reasoningPartIndex = opened.index
									queuedEvents.push(opened.event)
								}
								queuedEvents.push(
									emitter.delta(reasoningPartIndex, { deltaKind: "thinking", text: delta })
								)
							},
							onTextDelta(delta) {
								if (textPartIndex === undefined) {
									const opened = emitter.openPart({
										partKind: "text",
										partKey: `r${round}_text`,
										content: ""
									})
									textPartIndex = opened.index
									queuedEvents.push(opened.event)
								}
								queuedEvents.push(emitter.delta(textPartIndex, { deltaKind: "text", text: delta }))
							}
						}
					})

					if (reasoningPartIndex !== undefined) {
						queuedEvents.push(
							emitter.closePart(reasoningPartIndex, {
								partKind: "thinking",
								partKey: `r${round}_reason`,
								content: response.reasoningText,
								harnessId: "codex"
							})
						)
					}
					if (textPartIndex !== undefined) {
						queuedEvents.push(
							emitter.closePart(textPartIndex, {
								partKind: "text",
								partKey: `r${round}_text`,
								content: response.outputText
							})
						)
					}

					for (const event of queuedEvents) {
						yield event
					}

					state.turnState = response.turnState ?? state.turnState
					addUsage(totalUsage, response.usage)

					if (response.outputText.length > 0) {
						state.items.push({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: response.outputText }]
						})
					}

					if (response.toolCalls.length === 0) {
						const steers = controls.drainSteers(ctx.runId)
						if (steers.length > 0) {
							state.items.push({
								type: "message",
								role: "user",
								content: [
									{
										type: "input_text",
										text: steers.map((req) => extractRequestText(req)).join("\n\n")
									}
								]
							})
							continue
						}
						break
					}

					for (const call of response.toolCalls) {
						if (call.kind === "custom") {
							state.items.push({
								type: "custom_tool_call",
								call_id: call.callId,
								name: call.name,
								input: call.rawInput
							})
						} else {
							state.items.push({
								type: "function_call",
								call_id: call.callId,
								name: call.name,
								arguments: call.rawInput
							})
						}

						let parsedArgs: unknown = call.rawInput
						if (call.kind === "function") {
							try {
								parsedArgs = JSON.parse(call.rawInput)
							} catch {
								parsedArgs = call.rawInput
							}
						}

						const callEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-call",
							partKey: `call_${call.callId}`,
							callId: call.callId,
							toolKind: promoteToolKind(call.name, parsedArgs),
							rawName: call.name,
							rawArgs: parsedArgs
						})
						yield callEvents[0]
						yield callEvents[1]

						const startedAt = Date.now()
						const result = await executeCodexTool(call.name, call.rawInput, ctx.virtualEnv, tasks)
						const durationMs = Date.now() - startedAt

						const retEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-return",
							partKey: `ret_${call.callId}`,
							callId: call.callId,
							content: result.output,
							isError: result.isError,
							durationMs
						})
						yield retEvents[0]
						yield retEvents[1]

						if (call.kind === "custom") {
							state.items.push({
								type: "custom_tool_call_output",
								call_id: call.callId,
								output: result.output
							})
						} else {
							state.items.push({
								type: "function_call_output",
								call_id: call.callId,
								output: result.output
							})
						}
					}

					const steers = controls.drainSteers(ctx.runId)
					if (steers.length > 0) {
						state.items.push({
							type: "message",
							role: "user",
							content: [
								{ type: "input_text", text: steers.map((req) => extractRequestText(req)).join("\n\n") }
							]
						})
					}

					if ((response.usage.inputTokens ?? 0) >= compactThreshold) {
						const compacted = await streamCodexResponse({
							auth,
							transport: options.transport,
							sessionId,
							threadId: ctx.threadId,
							turnState: state.turnState,
							model,
							instructions,
							input: [
								...state.items,
								{
									type: "message",
									role: "user",
									content: [{ type: "input_text", text: loadCodexCompactPrompt() }]
								}
							],
							tools: [],
							signal,
							retry: options.retry,
							fetchImpl: options.fetchImpl
						})
						state.contextSnapshot = undefined
						state.items = [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: compacted.outputText }]
							}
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

export { createCodexHarnessAdapter }
export type { CodexHarnessAdapterOptions, CodexSessionState }
