import { resolveCodexCredential } from "#/client/auth.ts"
import { type CodexInputItem, streamCodexResponse } from "#/client/responses.ts"
import { captureCodexContext, computeCodexContextDelta } from "#/context.ts"
import { loadCodexInstructions } from "#/prompts.ts"
import { executeCodexTool, getNativeCodexTools } from "#/tools/registry.ts"
import { randomUUID } from "node:crypto"

import type {
	ConversationItem,
	HarnessAdapter,
	ModelThinkingLevel,
	ResponseStreamEvent,
	ResponseUsage,
	RunResponseContext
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
	if (level === "max") {
		return "xhigh"
	}
	return level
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

/** Converts unified Responses-API ConversationItem[] (including Claude items) into Codex input items. */
function historyToCodexInput(history: readonly ConversationItem[], cwd: string, agentsMd?: string): CodexInputItem[] {
	const items: CodexInputItem[] = []
	const contextText = computeCodexContextDelta(undefined, captureCodexContext(cwd, agentsMd))
	if (contextText !== undefined) {
		items.push({ type: "message", role: "user", content: [{ type: "input_text", text: contextText }] })
	}

	const customCallIds = new Set<string>()
	for (const item of history) {
		if (item.type === "message") {
			let role: "user" | "assistant" | "developer" = "user"
			if (item.role === "assistant") {
				role = "assistant"
			} else if (item.role === "developer") {
				role = "developer"
			}
			const partType = role === "assistant" ? "output_text" : "input_text"
			const text = item.content.map((part) => part.text).join("\n")
			if (text.length > 0) {
				items.push({ type: "message", role, content: [{ type: partType, text }] })
			}
		} else if (item.type === "function_call") {
			if (item.is_custom === true) {
				customCallIds.add(item.call_id)
				items.push({ type: "custom_tool_call", call_id: item.call_id, name: item.name, input: item.arguments })
			} else {
				items.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments })
			}
		} else if (item.type === "function_call_output") {
			if (customCallIds.has(item.call_id)) {
				items.push({ type: "custom_tool_call_output", call_id: item.call_id, output: item.output })
			} else {
				items.push({ type: "function_call_output", call_id: item.call_id, output: item.output })
			}
		}
	}

	return items
}

/** Creates a HarnessAdapter emulating OpenAI Codex CLI over unified Responses-API items and events. */
function createCodexHarnessAdapter(options: CodexHarnessAdapterOptions = {}): HarnessAdapter {
	const tasks = new BackgroundTaskRegistry()
	const defaultModel = options.defaultModel ?? DEFAULT_CODEX_MODEL
	const fetchImpl = options.fetchImpl ?? fetch

	return {
		id: "codex",

		async *streamResponse(ctx: RunResponseContext): AsyncIterable<ResponseStreamEvent> {
			const model = ctx.model ?? defaultModel
			const totalUsage: ResponseUsage = {}

			yield {
				type: "response.created",
				response_id: ctx.responseId,
				conversation_id: ctx.conversationId,
				provider: "codex",
				account_id: ctx.accountId,
				model
			}

			try {
				const auth = await resolveCodexCredential(ctx.credential, fetchImpl)
				const instructions = loadCodexInstructions(model)
				const tools = getNativeCodexTools()
				const reasoningEffort = mapReasoningEffort(ctx.thinking)
				const input = historyToCodexInput(ctx.history, ctx.virtualEnv.rootDir, options.agentsMd)
				let turnState: string | undefined

				for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
					if (ctx.abortSignal.aborted) {
						yield {
							type: "response.completed",
							response_id: ctx.responseId,
							status: "cancelled",
							usage: totalUsage
						}
						return
					}

					const queuedEvents: ResponseStreamEvent[] = []
					let textItemId: string | undefined
					let reasoningItemId: string | undefined

					const response = await streamCodexResponse({
						auth,
						transport: options.transport,
						compressBody: options.compressBody,
						sessionId: ctx.conversationId,
						threadId: ctx.conversationId,
						turnState,
						model,
						instructions,
						input,
						tools,
						reasoningEffort,
						signal: ctx.abortSignal,
						retry: options.retry,
						fetchImpl,
						callbacks: {
							onReasoningDelta(delta) {
								if (reasoningItemId === undefined) {
									reasoningItemId = `item_${randomUUID()}`
									queuedEvents.push({
										type: "response.output_item.added",
										item: {
											id: reasoningItemId,
											type: "reasoning",
											summary: "",
											provider: "codex",
											account_id: ctx.accountId,
											model,
											created_at: Date.now()
										}
									})
								}
								queuedEvents.push({
									type: "response.reasoning_summary_text.delta",
									item_id: reasoningItemId,
									delta
								})
							},
							onTextDelta(delta) {
								if (textItemId === undefined) {
									textItemId = `item_${randomUUID()}`
									queuedEvents.push({
										type: "response.output_item.added",
										item: {
											id: textItemId,
											type: "message",
											role: "assistant",
											content: [{ type: "output_text", text: "" }],
											provider: "codex",
											account_id: ctx.accountId,
											model,
											created_at: Date.now()
										}
									})
								}
								queuedEvents.push({ type: "response.output_text.delta", item_id: textItemId, delta })
							}
						}
					})

					if (reasoningItemId !== undefined) {
						queuedEvents.push({
							type: "response.output_item.done",
							item: {
								id: reasoningItemId,
								type: "reasoning",
								summary: response.reasoningText,
								provider: "codex",
								account_id: ctx.accountId,
								model,
								created_at: Date.now()
							}
						})
					}
					if (textItemId !== undefined) {
						queuedEvents.push({
							type: "response.output_item.done",
							item: {
								id: textItemId,
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: response.outputText }],
								provider: "codex",
								account_id: ctx.accountId,
								model,
								created_at: Date.now()
							}
						})
					}

					for (const event of queuedEvents) {
						yield event
					}

					turnState = response.turnState ?? turnState
					addUsage(totalUsage, response.usage)

					if (response.outputText.length > 0) {
						input.push({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: response.outputText }]
						})
					}

					if (response.toolCalls.length === 0) {
						break
					}

					for (const call of response.toolCalls) {
						const isCustom = call.kind === "custom"
						if (isCustom) {
							input.push({
								type: "custom_tool_call",
								call_id: call.callId,
								name: call.name,
								input: call.rawInput
							})
						} else {
							input.push({
								type: "function_call",
								call_id: call.callId,
								name: call.name,
								arguments: call.rawInput
							})
						}

						const callItem: ConversationItem = {
							id: `item_${randomUUID()}`,
							type: "function_call",
							call_id: call.callId,
							name: call.name,
							arguments: call.rawInput,
							is_custom: isCustom,
							provider: "codex",
							account_id: ctx.accountId,
							model,
							created_at: Date.now()
						}
						yield { type: "response.output_item.added", item: callItem }
						yield { type: "response.output_item.done", item: callItem }

						const startedAt = Date.now()
						const result = await executeCodexTool(call.name, call.rawInput, ctx.virtualEnv, tasks)
						const durationMs = Date.now() - startedAt

						const outputItem: ConversationItem = {
							id: `item_${randomUUID()}`,
							type: "function_call_output",
							call_id: call.callId,
							output: result.output,
							is_error: result.isError,
							duration_ms: durationMs,
							created_at: Date.now()
						}
						yield { type: "response.output_item.added", item: outputItem }
						yield { type: "response.output_item.done", item: outputItem }

						if (isCustom) {
							input.push({ type: "custom_tool_call_output", call_id: call.callId, output: result.output })
						} else {
							input.push({ type: "function_call_output", call_id: call.callId, output: result.output })
						}
					}
				}

				yield {
					type: "response.completed",
					response_id: ctx.responseId,
					status: "completed",
					usage: totalUsage
				}
			} catch (error) {
				if (ctx.abortSignal.aborted) {
					yield {
						type: "response.completed",
						response_id: ctx.responseId,
						status: "cancelled",
						usage: totalUsage
					}
				} else {
					const message = error instanceof Error ? error.message : String(error)
					yield {
						type: "response.completed",
						response_id: ctx.responseId,
						status: "failed",
						usage: totalUsage,
						error: message
					}
				}
			}
		}
	}
}

export { createCodexHarnessAdapter, historyToCodexInput }
export type { CodexHarnessAdapterOptions }
