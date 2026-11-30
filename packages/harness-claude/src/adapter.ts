import { resolveClaudeCredential } from "#/client/auth.ts"
import {
	type ClaudeContentBlock,
	type ClaudeMessage,
	type ClaudeToolResultBlock,
	type ClaudeToolUseBlock,
	streamClaudeMessage
} from "#/client/messages.ts"
import { buildClaudeSystemBlocks } from "#/prompts.ts"
import { executeClaudeTool, getNativeClaudeTools } from "#/tools/registry.ts"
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

const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"
const DEFAULT_MAX_TOKENS = 16_384
const MAX_TOOL_ROUNDS = 48

interface ClaudeHarnessAdapterOptions {
	defaultModel?: string
	maxTokens?: number
	toolNames?: readonly string[]
	extraInstructions?: string
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function thinkingBudgetForLevel(level: ModelThinkingLevel | undefined): number | undefined {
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

function parseToolInput(raw: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(raw)
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>
		}
		return { input: raw }
	} catch {
		return { input: raw }
	}
}

function pushClaudeBlock(messages: ClaudeMessage[], role: "user" | "assistant", block: ClaudeContentBlock): void {
	const last = messages.at(-1)
	if (last !== undefined && last.role === role) {
		last.content.push(block)
		return
	}
	messages.push({ role, content: [block] })
}

/** Converts unified Responses-API ConversationItem[] (including Codex items) into alternating Claude Messages. */
function historyToClaudeMessages(history: readonly ConversationItem[]): ClaudeMessage[] {
	const messages: ClaudeMessage[] = []
	for (const item of history) {
		if (item.type === "message") {
			const role = item.role === "assistant" ? "assistant" : "user"
			const text = item.content.map((part) => part.text).join("\n")
			if (text.length > 0) {
				pushClaudeBlock(messages, role, { type: "text", text })
			}
		} else if (item.type === "reasoning") {
			if (item.provider === "claude" && item.signature !== undefined && item.summary.length > 0) {
				pushClaudeBlock(messages, "assistant", {
					type: "thinking",
					thinking: item.summary,
					signature: item.signature
				})
			}
		} else if (item.type === "function_call") {
			pushClaudeBlock(messages, "assistant", {
				type: "tool_use",
				id: item.call_id,
				name: item.name,
				input: parseToolInput(item.arguments)
			})
		} else {
			pushClaudeBlock(messages, "user", {
				type: "tool_result",
				tool_use_id: item.call_id,
				content: item.output,
				is_error: item.is_error
			})
		}
	}
	return messages
}

/** Creates a HarnessAdapter emulating Claude Code over unified Responses-API items and events. */
function createClaudeHarnessAdapter(options: ClaudeHarnessAdapterOptions = {}): HarnessAdapter {
	const tasks = new BackgroundTaskRegistry()
	const defaultModel = options.defaultModel ?? DEFAULT_CLAUDE_MODEL
	const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
	const fetchImpl = options.fetchImpl ?? fetch

	return {
		id: "claude",

		async *streamResponse(ctx: RunResponseContext): AsyncIterable<ResponseStreamEvent> {
			const model = ctx.model ?? defaultModel
			const totalUsage: ResponseUsage = {}

			yield {
				type: "response.created",
				response_id: ctx.responseId,
				conversation_id: ctx.conversationId,
				provider: "claude",
				account_id: ctx.accountId,
				model
			}

			try {
				const auth = await resolveClaudeCredential(ctx.credential, fetchImpl)
				const system = buildClaudeSystemBlocks({
					workspaceDir: ctx.virtualEnv.rootDir,
					extraInstructions: options.extraInstructions
				})
				const tools = getNativeClaudeTools(options.toolNames)
				const thinkingBudget = thinkingBudgetForLevel(ctx.thinking)
				const messages = historyToClaudeMessages(ctx.history)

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
					const blockItemIds = new Map<number, string>()

					const response = await streamClaudeMessage({
						auth,
						sessionId: ctx.conversationId,
						model,
						maxTokens,
						system,
						messages,
						tools,
						thinkingBudget,
						signal: ctx.abortSignal,
						retry: options.retry,
						fetchImpl,
						callbacks: {
							onTextStart(idx) {
								const itemId = `item_${randomUUID()}`
								blockItemIds.set(idx, itemId)
								queuedEvents.push({
									type: "response.output_item.added",
									item: {
										id: itemId,
										type: "message",
										role: "assistant",
										content: [{ type: "output_text", text: "" }],
										provider: "claude",
										account_id: ctx.accountId,
										model,
										created_at: Date.now()
									}
								})
							},
							onTextDelta(idx, delta) {
								const itemId = blockItemIds.get(idx)
								if (itemId !== undefined) {
									queuedEvents.push({ type: "response.output_text.delta", item_id: itemId, delta })
								}
							},
							onTextEnd(idx, fullText) {
								const itemId = blockItemIds.get(idx)
								if (itemId !== undefined) {
									queuedEvents.push({
										type: "response.output_item.done",
										item: {
											id: itemId,
											type: "message",
											role: "assistant",
											content: [{ type: "output_text", text: fullText }],
											provider: "claude",
											account_id: ctx.accountId,
											model,
											created_at: Date.now()
										}
									})
								}
							},
							onThinkingStart(idx) {
								const itemId = `item_${randomUUID()}`
								blockItemIds.set(idx, itemId)
								queuedEvents.push({
									type: "response.output_item.added",
									item: {
										id: itemId,
										type: "reasoning",
										summary: "",
										provider: "claude",
										account_id: ctx.accountId,
										model,
										created_at: Date.now()
									}
								})
							},
							onThinkingDelta(idx, delta) {
								const itemId = blockItemIds.get(idx)
								if (itemId !== undefined) {
									queuedEvents.push({
										type: "response.reasoning_summary_text.delta",
										item_id: itemId,
										delta
									})
								}
							},
							onThinkingEnd(idx, fullThinking, signature) {
								const itemId = blockItemIds.get(idx)
								if (itemId !== undefined) {
									queuedEvents.push({
										type: "response.output_item.done",
										item: {
											id: itemId,
											type: "reasoning",
											summary: fullThinking,
											signature,
											provider: "claude",
											account_id: ctx.accountId,
											model,
											created_at: Date.now()
										}
									})
								}
							}
						}
					})

					for (const event of queuedEvents) {
						yield event
					}
					addUsage(totalUsage, response.usage)
					messages.push({ role: "assistant", content: response.content })

					const toolUses = response.content.filter(
						(block): block is ClaudeToolUseBlock => block.type === "tool_use"
					)
					if (toolUses.length === 0) {
						break
					}

					const resultBlocks: ClaudeToolResultBlock[] = []
					for (const call of toolUses) {
						const callItem: ConversationItem = {
							id: `item_${randomUUID()}`,
							type: "function_call",
							call_id: call.id,
							name: call.name,
							arguments: JSON.stringify(call.input),
							provider: "claude",
							account_id: ctx.accountId,
							model,
							created_at: Date.now()
						}
						yield { type: "response.output_item.added", item: callItem }
						yield { type: "response.output_item.done", item: callItem }

						const startedAt = Date.now()
						const result = await executeClaudeTool(call.name, call.input, ctx.virtualEnv, tasks)
						const durationMs = Date.now() - startedAt

						const outputItem: ConversationItem = {
							id: `item_${randomUUID()}`,
							type: "function_call_output",
							call_id: call.id,
							output: result.output,
							is_error: result.isError,
							duration_ms: durationMs,
							created_at: Date.now()
						}
						yield { type: "response.output_item.added", item: outputItem }
						yield { type: "response.output_item.done", item: outputItem }

						resultBlocks.push({
							type: "tool_result",
							tool_use_id: call.id,
							content: result.output,
							is_error: result.isError
						})
					}

					messages.push({ role: "user", content: resultBlocks })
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

export { createClaudeHarnessAdapter, historyToClaudeMessages }
export type { ClaudeHarnessAdapterOptions }
