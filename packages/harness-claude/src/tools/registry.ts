import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { VirtualToolEnvironment } from "@cantos/core"
import type { BackgroundTaskRegistry } from "@cantos/harness-runtime"

import type { ClaudeToolDefinition } from "#/client/messages.ts"

const UPSTREAM_TOOLS_PATH = fileURLToPath(new URL("../../tools/upstream.json", import.meta.url))
const DEFAULT_NATIVE_TOOLS = ["Bash", "Read", "Edit", "Write"] as const
const MAX_OUTPUT_CHARS = 30_000

let cachedUpstreamTools: ClaudeToolDefinition[] | undefined

/** Loads all pinned upstream Claude Code tool definitions. */
function loadUpstreamToolDefinitions(): ClaudeToolDefinition[] {
	if (cachedUpstreamTools === undefined) {
		const raw = readFileSync(UPSTREAM_TOOLS_PATH, "utf8")
		cachedUpstreamTools = JSON.parse(raw) as ClaudeToolDefinition[]
	}
	return cachedUpstreamTools
}

/** Selects the default direct native Claude Code tool definitions (`Bash`, `Read`, `Edit`, `Write`). */
function getNativeClaudeTools(names: readonly string[] = DEFAULT_NATIVE_TOOLS): ClaudeToolDefinition[] {
	const all = loadUpstreamToolDefinitions()
	const wanted = new Set(names)
	const selected: ClaudeToolDefinition[] = []
	for (const tool of all) {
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

function resolvePath(env: VirtualToolEnvironment, rawPath: string): string {
	return resolve(env.rootDir, rawPath)
}

async function runBash(
	input: Record<string, unknown>,
	env: VirtualToolEnvironment,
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
		return {
			output: `Command moved to background as task ${started.taskId}.`,
			isError: false
		}
	}
	const { stdout, stderr, exitCode } = started.result
	const combined = [stdout, stderr.length > 0 ? `[stderr]\n${stderr}` : ""]
		.filter((part) => part.length > 0)
		.join("\n")
	if (exitCode !== 0) {
		return {
			output: truncateMiddle(`Exit code ${exitCode}\n${combined}`),
			isError: true
		}
	}
	return {
		output: truncateMiddle(combined.length > 0 ? combined : "(no output)"),
		isError: false
	}
}

async function runRead(input: Record<string, unknown>, env: VirtualToolEnvironment): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	if (filePath.length === 0) {
		return { output: "Error: Read requires file_path", isError: true }
	}
	const content = await env.readFile(resolvePath(env, filePath))
	const lines = content.split("\n")
	const offset = typeof input.offset === "number" && input.offset >= 1 ? Math.floor(input.offset) : 1
	const limit = typeof input.limit === "number" && input.limit >= 1 ? Math.floor(input.limit) : 2000
	const slice = lines.slice(offset - 1, offset - 1 + limit)
	const numbered = slice.map((line, idx) => `${String(offset + idx).padStart(6, " ")}\t${line}`).join("\n")
	return { output: truncateMiddle(numbered), isError: false }
}

async function runWrite(input: Record<string, unknown>, env: VirtualToolEnvironment): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	const content = typeof input.content === "string" ? input.content : undefined
	if (filePath.length === 0 || content === undefined) {
		return { output: "Error: Write requires file_path and content", isError: true }
	}
	const resolved = resolvePath(env, filePath)
	await env.writeFile(resolved, content)
	return { output: `File created successfully at: ${resolved}`, isError: false }
}

async function runEdit(input: Record<string, unknown>, env: VirtualToolEnvironment): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	const oldString = typeof input.old_string === "string" ? input.old_string : undefined
	const newString = typeof input.new_string === "string" ? input.new_string : undefined
	if (filePath.length === 0 || oldString === undefined || newString === undefined) {
		return { output: "Error: Edit requires file_path, old_string, and new_string", isError: true }
	}
	const resolved = resolvePath(env, filePath)
	const original = await env.readFile(resolved)
	if (!original.includes(oldString)) {
		return { output: `Error: old_string not found in ${resolved}`, isError: true }
	}
	const replaceAll = input.replace_all === true
	if (!replaceAll) {
		const first = original.indexOf(oldString)
		const second = original.indexOf(oldString, first + oldString.length)
		if (second !== -1) {
			return {
				output: `Error: old_string matches multiple locations in ${resolved}; pass replace_all: true or provide more context`,
				isError: true
			}
		}
	}
	const updated = replaceAll ? original.split(oldString).join(newString) : original.replace(oldString, newString)
	await env.writeFile(resolved, updated)
	return { output: `The file ${resolved} has been updated successfully.`, isError: false }
}

/** Executes a native Claude Code tool call against VirtualToolEnvironment. */
async function executeClaudeTool(
	name: string,
	input: Record<string, unknown>,
	env: VirtualToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<ClaudeToolExecResult> {
	try {
		if (name === "Bash") {
			return await runBash(input, env, tasks)
		}
		if (name === "Read") {
			return await runRead(input, env)
		}
		if (name === "Write") {
			return await runWrite(input, env)
		}
		if (name === "Edit") {
			return await runEdit(input, env)
		}
		return { output: `Error: unsupported Claude tool ${name}`, isError: true }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { output: `Error executing ${name}: ${message}`, isError: true }
	}
}

export { executeClaudeTool, getNativeClaudeTools, loadUpstreamToolDefinitions, UPSTREAM_TOOLS_PATH }
export type { ClaudeToolExecResult }
