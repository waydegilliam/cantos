import type { ClaudeToolDefinition } from "#/client/messages.ts"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"

import type { HarnessToolEnvironment } from "@cantos/core"
import type { BackgroundTaskRegistry } from "@cantos/harness-runtime"

const UPSTREAM_TOOLS_PATH = fileURLToPath(new URL("../../tools/upstream.json", import.meta.url))
const DEFAULT_NATIVE_TOOLS = ["Bash", "Read", "Edit", "Write"] as const
const MAX_OUTPUT_CHARS = 30_000

const ClaudeToolDefinitionSchema = z.object({
	name: z.string(),
	description: z.string(),
	input_schema: z.record(z.string(), z.unknown()),
	defer_loading: z.boolean().optional()
})

const cache: { upstreamTools?: ClaudeToolDefinition[] } = {}

/**
 * Loads all pinned upstream Claude Code tool definitions from `tools/upstream.json`.
 *
 * Validates against `ClaudeToolDefinitionSchema` once and caches the result so
 * malformed upstream extractions fail fast on startup rather than mid-turn.
 */
function loadUpstreamToolDefinitions(): ClaudeToolDefinition[] {
	cache.upstreamTools ??= z
		.array(ClaudeToolDefinitionSchema)
		.parse(JSON.parse(readFileSync(UPSTREAM_TOOLS_PATH, "utf8")))
	return cache.upstreamTools
}

/**
 * Selects the configured subset of native Claude Code tool definitions.
 *
 * Preserves the exact upstream catalog order and returns shallow clones so
 * schema-level conformance tests and prompt caches see stable tool ordering.
 */
function getNativeClaudeTools(names: readonly string[] = DEFAULT_NATIVE_TOOLS): ClaudeToolDefinition[] {
	const wanted = new Set(names)
	const selected: ClaudeToolDefinition[] = []
	for (const tool of loadUpstreamToolDefinitions()) {
		if (wanted.has(tool.name)) {
			selected.push({ ...tool })
		}
	}
	return selected
}

interface ClaudeToolExecResult {
	output: string
	isError: boolean
}

function truncateMiddle(text: string, maxChars = MAX_OUTPUT_CHARS): string {
	if (text.length <= maxChars) {
		return text
	}
	const half = Math.floor(maxChars / 2)
	const omitted = text.length - maxChars
	return `${text.slice(0, half)}\n... [${omitted} characters truncated] ...\n${text.slice(-half)}`
}

function resolvePath(env: HarnessToolEnvironment, rawPath: string): string {
	return resolve(env.rootDir, rawPath)
}

function formatBashResult(result: { stdout: string; stderr: string; exitCode: number }): ClaudeToolExecResult {
	const combined = [result.stdout, result.stderr.length > 0 ? `[stderr]\n${result.stderr}` : ""]
		.filter((part) => part.length > 0)
		.join("\n")
	if (result.exitCode !== 0) {
		return { output: truncateMiddle(`Exit code ${result.exitCode}\n${combined}`), isError: true }
	}
	return { output: truncateMiddle(combined.length > 0 ? combined : "(no output)"), isError: false }
}

async function runBash(
	input: Record<string, unknown>,
	env: HarnessToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<ClaudeToolExecResult> {
	const command = typeof input.command === "string" ? input.command : ""
	if (command.trim().length === 0) {
		return { output: "Error: Bash requires a non-empty command string", isError: true }
	}
	const timeoutMs = typeof input.timeout === "number" && input.timeout > 0 ? input.timeout : 120_000
	const forceBackground = input.run_in_background === true
	const started = await tasks.runWithYield(env, command, {
		timeoutMs,
		forceBackground,
		yieldAfterMs: forceBackground ? undefined : timeoutMs
	})
	if (!started.completed || started.result === undefined) {
		return { output: `Command moved to background as task ${started.taskId}.`, isError: false }
	}
	return formatBashResult(started.result)
}

async function runRead(input: Record<string, unknown>, env: HarnessToolEnvironment): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	if (filePath.length === 0) {
		return { output: "Error: Read requires file_path", isError: true }
	}
	const content = await env.readFile(resolvePath(env, filePath))
	const lines = content.split("\n")
	const offset = typeof input.offset === "number" && input.offset >= 1 ? Math.floor(input.offset) : 1
	const limit = typeof input.limit === "number" && input.limit >= 1 ? Math.floor(input.limit) : 2000
	const numbered = lines
		.slice(offset - 1, offset - 1 + limit)
		.map((line, idx) => `${String(offset + idx).padStart(6, " ")}\t${line}`)
		.join("\n")
	return { output: truncateMiddle(numbered), isError: false }
}

async function runWrite(input: Record<string, unknown>, env: HarnessToolEnvironment): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	const content = typeof input.content === "string" ? input.content : undefined
	if (filePath.length === 0 || content === undefined) {
		return { output: "Error: Write requires file_path and content", isError: true }
	}
	const resolved = resolvePath(env, filePath)
	await env.writeFile(resolved, content)
	return { output: `File created successfully at: ${resolved}`, isError: false }
}

function applyStringEdit(
	original: string,
	resolved: string,
	opts: { oldString: string; newString: string; replaceAll: boolean }
): { updated?: string; error?: string } {
	if (!original.includes(opts.oldString)) {
		return { error: `Error: old_string not found in ${resolved}` }
	}
	if (!opts.replaceAll) {
		const first = original.indexOf(opts.oldString)
		if (original.includes(opts.oldString, first + opts.oldString.length)) {
			return {
				error: `Error: old_string matches multiple locations in ${resolved}; pass replace_all: true or provide more context`
			}
		}
	}
	const updated = opts.replaceAll
		? original.split(opts.oldString).join(opts.newString)
		: original.replace(opts.oldString, opts.newString)
	return { updated }
}

function parseEditInput(input: Record<string, unknown>):
	| {
			filePath: string
			oldString: string
			newString: string
			replaceAll: boolean
	  }
	| undefined {
	if (typeof input.file_path !== "string" || input.file_path.length === 0) {
		return undefined
	}
	if (typeof input.old_string !== "string" || typeof input.new_string !== "string") {
		return undefined
	}
	return {
		filePath: input.file_path,
		oldString: input.old_string,
		newString: input.new_string,
		replaceAll: input.replace_all === true
	}
}

async function runEdit(input: Record<string, unknown>, env: HarnessToolEnvironment): Promise<ClaudeToolExecResult> {
	const parsed = parseEditInput(input)
	if (parsed === undefined) {
		return { output: "Error: Edit requires file_path, old_string, and new_string", isError: true }
	}
	const resolved = resolvePath(env, parsed.filePath)
	const edit = applyStringEdit(await env.readFile(resolved), resolved, parsed)
	if (edit.updated === undefined) {
		return { output: edit.error ?? `Error updating ${resolved}`, isError: true }
	}
	await env.writeFile(resolved, edit.updated)
	return { output: `The file ${resolved} has been updated successfully.`, isError: false }
}

function dispatchClaudeTool(
	call: { name: string; input: Record<string, unknown> },
	env: HarnessToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<ClaudeToolExecResult> {
	if (call.name === "Bash") {
		return runBash(call.input, env, tasks)
	}
	if (call.name === "Read") {
		return runRead(call.input, env)
	}
	if (call.name === "Write") {
		return runWrite(call.input, env)
	}
	if (call.name === "Edit") {
		return runEdit(call.input, env)
	}
	return Promise.resolve({ output: `Error: unsupported Claude tool ${call.name}`, isError: true })
}

/**
 * Executes a native Claude Code tool call against `HarnessToolEnvironment`.
 *
 * Catches all execution errors and returns them as `{ output, isError: true }`
 * so a failed shell command or missing file feeds back to the model instead of
 * aborting the entire response stream.
 */
async function executeClaudeTool(
	call: { name: string; input: Record<string, unknown> },
	env: HarnessToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<ClaudeToolExecResult> {
	try {
		return await dispatchClaudeTool(call, env, tasks)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { output: `Error executing ${call.name}: ${message}`, isError: true }
	}
}

export { executeClaudeTool, getNativeClaudeTools, loadUpstreamToolDefinitions, UPSTREAM_TOOLS_PATH }
export type { ClaudeToolExecResult }
