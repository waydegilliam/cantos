import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

import type { HarnessAdapter, TurnExecutionContext, TurnStreamEvent, TurnUsage } from "@cantos/core"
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

import { AntigravityAuthProvider, type AntigravityAuthConfig } from "#/client/auth.ts"
import { streamGeminiGenerate } from "#/client/gemini.ts"
import {
	type AntigravityIds,
	createAntigravityPrefix,
	type GeminiContent,
	type GeminiPart,
	type GeminiUsage
} from "#/client/wire.ts"
import { profileForModel } from "#/profile.ts"
import {
	EFFICIENCY_REMINDER,
	formatContextSummary,
	formatUserTurn,
	loadAntigravityCompactionPrompt,
	renderAntigravitySystemPrompt
} from "#/prompts.ts"
import { executeAntigravityTool, loadAntigravityToolDeclarations } from "#/tools/registry.ts"

const DEFAULT_ANTIGRAVITY_MODEL = "gemini-4-neon"
const MAX_TOOL_ROUNDS = 48

interface AntigravitySessionState {
	sessionId: string
	trajectoryId: string
	model: string
	step: number
	call: number
	singleCallStreak: number
	recentRequests: string[]
	contents: GeminiContent[]
}

interface AntigravityHarnessAdapterOptions {
	auth?: AntigravityAuthConfig
	defaultModel?: string
	appDataDir?: string
	extraInstructions?: string
	sessionStore?: NativeSessionStore<AntigravitySessionState>
	retry?: Partial<RetryPolicy>
	fetchImpl?: typeof fetch
}

function addGeminiUsage(total: TurnUsage, next: GeminiUsage): void {
	total.inputTokens = (total.inputTokens ?? 0) + next.promptTokenCount
	total.outputTokens = (total.outputTokens ?? 0) + next.candidatesTokenCount + next.thoughtsTokenCount
	if (next.cachedContentTokenCount > 0) {
		total.cacheReadTokens = (total.cacheReadTokens ?? 0) + next.cachedContentTokenCount
	}
}

function buildUserText(ctx: TurnExecutionContext): string {
	const base = extractRequestText(ctx.request)
	if (ctx.handoffContext !== undefined && ctx.handoffContext.length > 0) {
		return `${ctx.handoffContext}\n\n${base}`
	}
	return base
}

/** Creates a HarnessAdapter emulating Google Antigravity CLI (agy 1.5.13) natively in TypeScript. */
function createAntigravityHarnessAdapter(options: AntigravityHarnessAdapterOptions = {}): HarnessAdapter {
	const authProvider = new AntigravityAuthProvider({
		...options.auth,
		fetchImpl: options.fetchImpl ?? options.auth?.fetchImpl
	})
	const sessionStore = options.sessionStore ?? new InMemorySessionStore<AntigravitySessionState>()
	const controls = new RunControlRegistry()
	const tasks = new BackgroundTaskRegistry()
	const defaultModel = options.defaultModel ?? DEFAULT_ANTIGRAVITY_MODEL

	return {
		id: "antigravity",

		async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
			const signal = controls.register(ctx.runId, ctx.abortSignal)
			const emitter = new TurnEventBuilder(ctx.turnId)
			const model = ctx.modelId ?? defaultModel
			const sessionId = ctx.nativeSessionId ?? randomUUID()
			const profile = profileForModel(model, ctx.thinking)
			const appDataDir = options.appDataDir ?? join(homedir(), ".cantos", "antigravity")
			const brainDir = join(appDataDir, "brain", sessionId)
			const totalUsage: TurnUsage = {}

			try {
				const existing = await sessionStore.load(sessionId)
				const isFirstTurn = existing === undefined
				const state: AntigravitySessionState = existing ?? {
					sessionId,
					trajectoryId: randomUUID(),
					model,
					step: 0,
					call: 0,
					singleCallStreak: 0,
					recentRequests: [],
					contents: []
				}
				if (isFirstTurn) {
					yield emitter.sessionBound("antigravity", sessionId, model)
				}

				const rawUserText = buildUserText(ctx)
				state.recentRequests.push(rawUserText)
				if (state.recentRequests.length > profile.maxUserRequests) {
					state.recentRequests.splice(0, state.recentRequests.length - profile.maxUserRequests)
				}

				const wrappedUser = formatUserTurn(
					rawUserText,
					new Date().toISOString(),
					isFirstTurn ? profile.display : undefined
				)
				state.contents.push({ role: "user", parts: [{ text: wrappedUser }] })

				const systemPrompt = renderAntigravitySystemPrompt({
					os: process.platform,
					workspace: ctx.virtualEnv.rootDir,
					appDataDir,
					conversationId: sessionId,
					extraInstructions: options.extraInstructions
				})
				const declarations = loadAntigravityToolDeclarations(profile.claudeReadFile)
				const prefix = createAntigravityPrefix(systemPrompt, declarations)
				const endpoint = await authProvider.resolve(model)
				const ids: AntigravityIds = { cascade: state.sessionId, trajectory: state.trajectoryId }

				for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
					if (signal.aborted) {
						yield emitter.finish("interrupted", { usage: totalUsage })
						return
					}

					state.call += 1
					const queuedEvents: TurnStreamEvent[] = []
					let textPartIndex: number | undefined
					let thoughtPartIndex: number | undefined

					const reply = await streamGeminiGenerate({
						endpoint,
						contents: state.contents,
						prefix,
						profile,
						ids,
						step: state.step,
						call: state.call,
						signal,
						retry: options.retry,
						fetchImpl: options.fetchImpl,
						callbacks: {
							onThoughtDelta(delta) {
								if (thoughtPartIndex === undefined) {
									const opened = emitter.openPart({
										partKind: "thinking",
										partKey: `r${round}_thought`,
										content: "",
										harnessId: "antigravity"
									})
									thoughtPartIndex = opened.index
									queuedEvents.push(opened.event)
								}
								queuedEvents.push(
									emitter.delta(thoughtPartIndex, { deltaKind: "thinking", text: delta })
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

					const fullThought = reply.parts
						.filter((part) => part.thought === true && typeof part.text === "string")
						.map((part) => part.text ?? "")
						.join("")
					const thoughtSig = reply.parts.find((part) => part.thoughtSignature !== undefined)?.thoughtSignature
					const fullText = reply.parts
						.filter((part) => part.thought !== true && typeof part.text === "string")
						.map((part) => part.text ?? "")
						.join("")

					if (thoughtPartIndex !== undefined) {
						queuedEvents.push(
							emitter.closePart(thoughtPartIndex, {
								partKind: "thinking",
								partKey: `r${round}_thought`,
								content: fullThought,
								signature: thoughtSig,
								harnessId: "antigravity"
							})
						)
					}
					if (textPartIndex !== undefined) {
						queuedEvents.push(
							emitter.closePart(textPartIndex, {
								partKind: "text",
								partKey: `r${round}_text`,
								content: fullText
							})
						)
					}

					for (const event of queuedEvents) {
						yield event
					}

					addGeminiUsage(totalUsage, reply.usage)
					state.contents.push({ role: "model", parts: reply.parts })

					const functionCalls = reply.parts
						.map((part) => part.functionCall)
						.filter((fc): fc is NonNullable<GeminiPart["functionCall"]> => fc !== undefined)

					if (functionCalls.length === 0) {
						const notifications = tasks.drainNotifications()
						const steers = controls.drainSteers(ctx.runId)
						if (notifications.length > 0 || steers.length > 0) {
							const followParts: GeminiPart[] = []
							for (const note of notifications) {
								followParts.push({ text: `<SYSTEM_MESSAGE>\n${note.summary}\n</SYSTEM_MESSAGE>` })
							}
							for (const steerReq of steers) {
								followParts.push({
									text: formatUserTurn(extractRequestText(steerReq), new Date().toISOString())
								})
							}
							state.contents.push({ role: "user", parts: followParts })
							continue
						}
						break
					}

					state.singleCallStreak = functionCalls.length === 1 ? state.singleCallStreak + 1 : 0
					const responseParts: GeminiPart[] = []

					for (const fc of functionCalls) {
						state.step += 1
						const callId = fc.id ?? `agy_call_${state.step}`
						const callEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-call",
							partKey: `call_${callId}`,
							callId,
							toolKind: promoteToolKind(fc.name, fc.args),
							rawName: fc.name,
							rawArgs: fc.args
						})
						yield callEvents[0]
						yield callEvents[1]

						const startedAt = Date.now()
						const result = await executeAntigravityTool(fc.name, fc.args, {
							env: ctx.virtualEnv,
							tasks,
							step: state.step,
							brainDir
						})
						const durationMs = Date.now() - startedAt

						const retEvents = emitter.emitAtomicPart({
							partKind: "harness-tool-return",
							partKey: `ret_${callId}`,
							callId,
							content: result.body,
							isError: result.isError,
							durationMs
						})
						yield retEvents[0]
						yield retEvents[1]

						responseParts.push({
							functionResponse: {
								id: fc.id,
								name: fc.name,
								response: { [result.responseKey]: result.body }
							}
						})
					}

					const notifications = tasks.drainNotifications()
					for (const note of notifications) {
						responseParts.push({ text: `<SYSTEM_MESSAGE>\n${note.summary}\n</SYSTEM_MESSAGE>` })
					}
					if (state.singleCallStreak >= 2) {
						responseParts.push({ text: EFFICIENCY_REMINDER })
						state.singleCallStreak = 0
					}
					const steers = controls.drainSteers(ctx.runId)
					for (const steerReq of steers) {
						responseParts.push({
							text: formatUserTurn(extractRequestText(steerReq), new Date().toISOString())
						})
					}

					state.contents.push({ role: "user", parts: responseParts })

					if (reply.usage.promptTokenCount >= profile.compactionLimit) {
						state.call += 1
						const compacted = await streamGeminiGenerate({
							endpoint,
							contents: [
								...state.contents,
								{ role: "user", parts: [{ text: loadAntigravityCompactionPrompt() }] }
							],
							prefix,
							profile,
							ids,
							step: state.step,
							call: state.call,
							maxOutputTokens: profile.compactionOutputTokens,
							signal,
							retry: options.retry,
							fetchImpl: options.fetchImpl
						})
						const summaryText = compacted.parts
							.filter((part) => part.thought !== true && typeof part.text === "string")
							.map((part) => part.text ?? "")
							.join("")
						const runningTasks = tasks
							.list()
							.filter((task) => task.status === "running")
							.map((task) => `- ${task.id}: ${task.label}`)
						state.contents = [
							{
								role: "user",
								parts: [
									{
										text: formatContextSummary({
											generatedAt: new Date().toISOString(),
											requests: state.recentRequests,
											summary: summaryText,
											runningTasks
										})
									}
								]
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

export { createAntigravityHarnessAdapter }
export type { AntigravityHarnessAdapterOptions, AntigravitySessionState }
