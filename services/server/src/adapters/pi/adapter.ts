import {
	createAgentSession,
	createBashToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	SessionManager,
	type AgentSession,
	type CreateAgentSessionOptions
} from "@earendil-works/pi-coding-agent"
import { randomUUID } from "node:crypto"

import type { HarnessAdapter, TurnExecutionContext, TurnStreamEvent } from "@cantos/core"

import { buildPromptText } from "#/adapters/helpers.ts"

import { createAsyncEventQueue, createPiEventBridge, type AsyncEventQueue, type PiEventBridge } from "./event-bridge.ts"

type PiCustomTools = NonNullable<CreateAgentSessionOptions["customTools"]>

function createVirtualPiTools(ctx: TurnExecutionContext): PiCustomTools {
	const root = ctx.virtualEnv.rootDir
	const bashTool = createBashToolDefinition(root, {
		operations: {
			async exec(command, cwd, options) {
				const timeoutMs = options.timeout === undefined ? undefined : options.timeout * 1000
				const result = await ctx.virtualEnv.exec(command, { cwd, timeoutMs })
				if (result.stdout.length > 0) {
					options.onData(Buffer.from(result.stdout, "utf8"))
				}
				if (result.stderr.length > 0) {
					options.onData(Buffer.from(result.stderr, "utf8"))
				}
				return { exitCode: result.exitCode }
			}
		}
	})

	const readTool = createReadToolDefinition(root, {
		operations: {
			async readFile(absolutePath) {
				return Buffer.from(await ctx.virtualEnv.readFile(absolutePath), "utf8")
			},
			async access(absolutePath) {
				await ctx.virtualEnv.readFile(absolutePath)
			}
		}
	})

	const writeTool = createWriteToolDefinition(root, {
		operations: {
			async writeFile(absolutePath, content) {
				await ctx.virtualEnv.writeFile(absolutePath, content)
			},
			mkdir() {
				return Promise.resolve()
			}
		}
	})

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Pi's concrete tool generics are invariant in ToolDefinition[]
	return [bashTool, readTool, writeTool] as unknown as PiCustomTools
}

function startPiPrompt(options: {
	session: AgentSession
	ctx: TurnExecutionContext
	bridge: PiEventBridge
	queue: AsyncEventQueue<TurnStreamEvent>
}): Promise<void> {
	const { session, ctx, bridge, queue } = options
	return session
		.prompt(buildPromptText(ctx.request, ctx.handoffContext))
		.then(() => {
			bridge.flushBuffer()
			queue.enqueue({
				eventKind: "turn_finished",
				turnId: ctx.turnId,
				seq: bridge.nextSeq(),
				state: ctx.abortSignal.aborted ? "interrupted" : "complete"
			})
		})
		.catch((error: unknown) => {
			bridge.flushBuffer()
			queue.enqueue({
				eventKind: "turn_finished",
				turnId: ctx.turnId,
				seq: bridge.nextSeq(),
				state: ctx.abortSignal.aborted ? "interrupted" : "failed",
				errorMessage: error instanceof Error ? error.message : String(error)
			})
		})
		.finally(() => queue.close())
}

function attachPiSession(session: AgentSession, ctx: TurnExecutionContext, bridge: PiEventBridge): () => void {
	const onAbort = () => {
		void session.abort()
	}
	ctx.abortSignal.addEventListener("abort", onAbort, { once: true })
	const unsubscribe = session.subscribe((event) => bridge.handle(event))
	return () => {
		unsubscribe()
		ctx.abortSignal.removeEventListener("abort", onAbort)
		session.dispose()
	}
}

/** In-process Pi coding agent adapter with virtual bash/read/write tools and session resume. */
class PiHarnessAdapter implements HarnessAdapter {
	readonly id = "pi" as const
	private readonly sessions = new Map<string, SessionManager>()
	private readonly activeSessions = new Map<string, AgentSession>()

	private getOrCreateSessionManager(sessionId: string): SessionManager {
		const existing = this.sessions.get(sessionId)
		if (existing !== undefined) {
			return existing
		}
		const created = SessionManager.inMemory()
		this.sessions.set(sessionId, created)
		return created
	}

	async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
		const sessionId = ctx.nativeSessionId ?? `pi_${randomUUID().slice(0, 12)}`
		const queue = createAsyncEventQueue<TurnStreamEvent>()
		const bridge = createPiEventBridge(ctx.turnId, queue)
		const { session } = await createAgentSession({
			cwd: ctx.virtualEnv.rootDir,
			tools: [],
			customTools: createVirtualPiTools(ctx),
			sessionManager: this.getOrCreateSessionManager(sessionId)
		})
		yield* this.runAttachedSession({ session, sessionId, ctx, bridge, queue })
	}

	private async *runAttachedSession(options: {
		session: AgentSession
		sessionId: string
		ctx: TurnExecutionContext
		bridge: PiEventBridge
		queue: AsyncEventQueue<TurnStreamEvent>
	}): AsyncIterable<TurnStreamEvent> {
		const { session, sessionId, ctx, bridge, queue } = options
		this.activeSessions.set(ctx.runId, session)
		const cleanup = attachPiSession(session, ctx, bridge)
		queue.enqueue({
			eventKind: "session_bound",
			turnId: ctx.turnId,
			harnessId: "pi",
			nativeSessionId: sessionId,
			modelId: ctx.modelId
		})
		const runPromise = startPiPrompt({ session, ctx, bridge, queue })
		try {
			yield* queue
			await runPromise
		} finally {
			this.activeSessions.delete(ctx.runId)
			cleanup()
		}
	}

	async interrupt(runId: string): Promise<void> {
		const session = this.activeSessions.get(runId)
		if (session !== undefined) {
			await session.abort()
		}
	}
}

export { PiHarnessAdapter }
