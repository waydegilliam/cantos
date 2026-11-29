import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk"
import { z } from "zod"

import type { HarnessAdapter, TurnExecutionContext, TurnStreamEvent } from "@cantos/core"

import { asRecord, buildPromptText } from "#/adapters/helpers.ts"

import { mapClaudeMessage, type ClaudeStreamCursor } from "./mappers.ts"

const ALLOWED_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LANG",
	"TERM",
	"TMPDIR",
	"ANTHROPIC_API_KEY",
	"CLAUDE_CONFIG_DIR"
] as const

function buildScrubbedEnv(): Record<string, string> {
	const env: Record<string, string> = {}
	for (const key of ALLOWED_ENV_KEYS) {
		const value = process.env[key]
		if (value !== undefined) {
			env[key] = value
		}
	}
	return env
}

function createVirtualMcpServer(ctx: TurnExecutionContext) {
	return createSdkMcpServer({
		name: "cantos_virtual",
		version: "0.1.0",
		tools: [
			tool(
				"virtual_bash",
				"Execute a shell command inside the isolated Tier 1 virtual filesystem.",
				{
					command: z.string().describe("Shell command to execute"),
					cwd: z.string().optional().describe("Optional working directory inside /vault")
				},
				async (args) => {
					const result = await ctx.virtualEnv.exec(args.command, { cwd: args.cwd })
					const output = [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n")
					return {
						content: [{ type: "text", text: output.length > 0 ? output : `(exit ${result.exitCode})` }],
						isError: result.exitCode !== 0
					}
				}
			),
			tool(
				"virtual_read_file",
				"Read a UTF-8 file from the Tier 1 virtual filesystem.",
				{ path: z.string().describe("Virtual path (e.g. /vault/notes.md)") },
				async (args) => ({ content: [{ type: "text", text: await ctx.virtualEnv.readFile(args.path) }] })
			),
			tool(
				"virtual_write_file",
				"Write a UTF-8 file inside the Tier 1 virtual filesystem.",
				{ path: z.string().describe("Virtual path"), content: z.string().describe("Full file contents") },
				async (args) => {
					await ctx.virtualEnv.writeFile(args.path, args.content)
					return { content: [{ type: "text", text: `Wrote ${args.path}` }] }
				}
			),
			tool(
				"virtual_list_files",
				"List entries in a directory inside the Tier 1 virtual filesystem.",
				{ dir: z.string().optional().describe("Directory path (defaults to /vault)") },
				async (args) => {
					const files = await ctx.virtualEnv.listFiles(args.dir)
					return { content: [{ type: "text", text: files.join("\n") }] }
				}
			)
		]
	})
}

function createClaudeQuery(ctx: TurnExecutionContext, abortController: AbortController) {
	return query({
		prompt: buildPromptText(ctx.request, ctx.handoffContext),
		options: {
			tools: [],
			mcpServers: { cantos_virtual: createVirtualMcpServer(ctx) },
			resume: ctx.nativeSessionId,
			model: ctx.modelId,
			includePartialMessages: true,
			abortController,
			env: buildScrubbedEnv()
		}
	})
}

function buildSessionBoundEvent(
	message: Record<string, unknown>,
	ctx: TurnExecutionContext
): TurnStreamEvent | undefined {
	if (typeof message.session_id !== "string") {
		return undefined
	}
	return {
		eventKind: "session_bound",
		turnId: ctx.turnId,
		harnessId: "claude",
		nativeSessionId: message.session_id,
		modelId: ctx.modelId
	}
}

function processClaudeChunk(options: {
	rawMessage: unknown
	ctx: TurnExecutionContext
	aborted: boolean
	cursor: ClaudeStreamCursor
	bound: { done: boolean }
}): { events: TurnStreamEvent[]; finished: boolean } {
	const message = asRecord(options.rawMessage)
	if (message === undefined) {
		return { events: [], finished: false }
	}
	const boundEvent = options.bound.done ? undefined : buildSessionBoundEvent(message, options.ctx)
	if (boundEvent !== undefined) {
		options.bound.done = true
	}
	const mapped = mapClaudeMessage({
		message,
		turnId: options.ctx.turnId,
		aborted: options.aborted,
		cursor: options.cursor
	})
	return { events: boundEvent === undefined ? mapped.events : [boundEvent, ...mapped.events], finished: mapped.done }
}

async function* iterateClaudeStream(
	ctx: TurnExecutionContext,
	abortController: AbortController,
	cursor: ClaudeStreamCursor
): AsyncIterable<TurnStreamEvent> {
	const bound = { done: false }
	for await (const rawMessage of createClaudeQuery(ctx, abortController)) {
		const result = processClaudeChunk({ rawMessage, ctx, aborted: abortController.signal.aborted, cursor, bound })
		yield* result.events
		if (result.finished) {
			return
		}
	}
	yield {
		eventKind: "turn_finished",
		turnId: ctx.turnId,
		seq: ++cursor.seq,
		state: abortController.signal.aborted ? "interrupted" : "complete"
	}
}

/** Claude Agent SDK adapter running Tier 1 turns with tools disabled and an in-process virtual MCP server. */
class ClaudeHarnessAdapter implements HarnessAdapter {
	readonly id = "claude" as const
	private readonly activeControllers = new Map<string, AbortController>()

	async *streamTurn(ctx: TurnExecutionContext): AsyncIterable<TurnStreamEvent> {
		const abortController = new AbortController()
		this.activeControllers.set(ctx.runId, abortController)
		const onExternalAbort = () => abortController.abort()
		ctx.abortSignal.addEventListener("abort", onExternalAbort, { once: true })
		const cursor: ClaudeStreamCursor = { seq: 0, partIndex: 0 }

		try {
			yield* iterateClaudeStream(ctx, abortController, cursor)
		} catch (error) {
			yield {
				eventKind: "turn_finished",
				turnId: ctx.turnId,
				seq: ++cursor.seq,
				state: abortController.signal.aborted ? "interrupted" : "failed",
				errorMessage: error instanceof Error ? error.message : String(error)
			}
		} finally {
			ctx.abortSignal.removeEventListener("abort", onExternalAbort)
			this.activeControllers.delete(ctx.runId)
		}
	}

	interrupt(runId: string): Promise<void> {
		this.activeControllers.get(runId)?.abort()
		return Promise.resolve()
	}
}

export { ClaudeHarnessAdapter }
