import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import type { VirtualToolEnvironment } from "@cantos/core"
import type { BackgroundTaskRegistry } from "@cantos/harness-runtime"

const TOOLS_DIR = join(import.meta.dirname, "../../tools")
const TRUNCATION_LIMIT_BYTES = 10_240
const HEAD_TAIL_BYTES = 4096

let cachedBaseDeclarations: Record<string, unknown>[] | undefined
let cachedClaudeReadFile: Record<string, unknown> | undefined

/** Loads agy's byte-pinned tool declarations from tools.jsonl (swapping read_file for Claude-on-gateway). */
function loadAntigravityToolDeclarations(claudeReadFile = false): Record<string, unknown>[] {
	if (cachedBaseDeclarations === undefined) {
		const raw = readFileSync(join(TOOLS_DIR, "tools.jsonl"), "utf8")
		cachedBaseDeclarations = raw
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
	}
	if (claudeReadFile && cachedClaudeReadFile === undefined) {
		cachedClaudeReadFile = JSON.parse(readFileSync(join(TOOLS_DIR, "read_file.claude.json"), "utf8")) as Record<
			string,
			unknown
		>
	}
	const out: Record<string, unknown>[] = []
	for (const decl of cachedBaseDeclarations) {
		out.push(
			claudeReadFile && decl.name === "read_file" && cachedClaudeReadFile !== undefined
				? { ...cachedClaudeReadFile }
				: { ...decl }
		)
	}
	return out
}

interface AntigravityToolResult {
	responseKey: "output" | "error"
	body: string
	isError: boolean
}

async function formatStepOutput(
	body: string,
	startedAt: string,
	completedAt: string,
	step: number,
	brainDir: string,
	env: VirtualToolEnvironment
): Promise<string> {
	const header = `Created At: ${startedAt}\nCompleted At: ${completedAt}\n`
	const bytes = Buffer.byteLength(body, "utf8")
	if (bytes <= TRUNCATION_LIMIT_BYTES) {
		return `${header}${body}`
	}
	const outputPath = join(brainDir, ".system_generated", "steps", String(step), "output.txt")
	await env.writeFile(outputPath, body).catch(() => undefined)
	const buf = Buffer.from(body, "utf8")
	const head = buf.subarray(0, HEAD_TAIL_BYTES).toString("utf8")
	const tail = buf.subarray(buf.length - HEAD_TAIL_BYTES).toString("utf8")
	const omitted = buf.length - HEAD_TAIL_BYTES * 2
	return `The tool's output was truncated due to being too long. You can find the full output in a file at file://${outputPath}.\n\nHere is a preview with the middle of the output truncated:\n${header}${head}\n<truncated ${omitted} of ${buf.length} bytes from the middle of the output>\n${tail}`
}

async function runReadFile(args: Record<string, unknown>, env: VirtualToolEnvironment): Promise<string> {
	const rawPath = typeof args.Path === "string" ? args.Path : ""
	if (rawPath.length === 0) {
		throw new Error("read_file requires Path")
	}
	const fullPath = resolve(env.rootDir, rawPath)
	const text = await env.readFile(fullPath)
	const lines = text.split("\n")
	const startLine = typeof args.StartLine === "number" && args.StartLine >= 1 ? Math.floor(args.StartLine) : 1
	const endLine =
		typeof args.EndLine === "number" && args.EndLine >= startLine
			? Math.min(lines.length, Math.floor(args.EndLine))
			: Math.min(lines.length, startLine + 799)
	const slice = lines.slice(startLine - 1, endLine)
	const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join("\n")
	return `Showing lines ${startLine}-${endLine} of ${lines.length}\n${numbered}`
}

async function runWriteFile(args: Record<string, unknown>, env: VirtualToolEnvironment): Promise<string> {
	const rawPath = typeof args.Path === "string" ? args.Path : ""
	const content = typeof args.Content === "string" ? args.Content : undefined
	if (rawPath.length === 0 || content === undefined) {
		throw new Error("write_file requires Path and Content")
	}
	const fullPath = resolve(env.rootDir, rawPath)
	if (args.Append === true) {
		const existing = await env.readFile(fullPath).catch(() => "")
		await env.writeFile(fullPath, `${existing}${content}`)
		return `Appended to ${fullPath}.`
	}
	await env.writeFile(fullPath, content)
	return `Created file ${fullPath}.`
}

async function runEditFile(args: Record<string, unknown>, env: VirtualToolEnvironment): Promise<string> {
	const rawPath = typeof args.Path === "string" ? args.Path : ""
	const target = typeof args.Target === "string" ? args.Target : undefined
	const replacement = typeof args.Replacement === "string" ? args.Replacement : undefined
	if (rawPath.length === 0 || target === undefined || replacement === undefined) {
		throw new Error("edit_file requires Path, Target, and Replacement")
	}
	const fullPath = resolve(env.rootDir, rawPath)
	const original = await env.readFile(fullPath)
	if (!original.includes(target)) {
		throw new Error(`Target text not found in ${fullPath}`)
	}
	const count = original.split(target).length - 1
	const updated = original.split(target).join(replacement)
	await env.writeFile(fullPath, updated)
	return `Made ${count} replacement(s) in ${fullPath}.`
}

async function runCommandTool(
	args: Record<string, unknown>,
	env: VirtualToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<string> {
	const commandLine = typeof args.CommandLine === "string" ? args.CommandLine : ""
	if (commandLine.trim().length === 0) {
		throw new Error("run_command requires CommandLine")
	}
	const waitMs = typeof args.WaitMsBeforeAsync === "number" ? args.WaitMsBeforeAsync : 5000
	const started = await tasks.runWithYield(env, commandLine, {
		yieldAfterMs: Math.max(500, Math.min(10_000, waitMs))
	})
	if (!started.completed || started.result === undefined) {
		return `Command is still running in the background as task ${started.taskId}.`
	}
	const { stdout, stderr, exitCode } = started.result
	const output = [stdout, stderr].filter((part) => part.length > 0).join("\n")
	return `Command exited with code ${exitCode}.\n\nCommand output:\n${output}`
}

function runManageTask(args: Record<string, unknown>, tasks: BackgroundTaskRegistry): string {
	const action = typeof args.Action === "string" ? args.Action : ""
	if (action === "list") {
		const all = tasks.list()
		return all.length === 0 ? "No active background tasks." : JSON.stringify(all, undefined, 2)
	}
	const taskId = typeof args.TaskId === "string" ? args.TaskId : ""
	if (action === "status") {
		const task = tasks.get(taskId)
		return task === undefined ? `Unknown task ${taskId}` : JSON.stringify(task, undefined, 2)
	}
	if (action === "kill") {
		return tasks.kill(taskId) ? `Killed task ${taskId}.` : `Unknown task ${taskId}`
	}
	return `Unsupported manage_task action: ${action}`
}

function runSchedule(args: Record<string, unknown>, tasks: BackgroundTaskRegistry): string {
	const prompt = typeof args.Prompt === "string" ? args.Prompt : ""
	const seconds = typeof args.DurationSeconds === "number" ? args.DurationSeconds : 0
	if (prompt.length === 0) {
		throw new Error("schedule requires Prompt")
	}
	const taskId = tasks.scheduleTimer(seconds, prompt)
	return `Scheduled timer ${taskId} for ${seconds}s.`
}

/** Executes a native agy engine tool call with agy's timestamps and 10,240-byte truncation format. */
async function executeAntigravityTool(
	name: string,
	args: Record<string, unknown>,
	opts: {
		env: VirtualToolEnvironment
		tasks: BackgroundTaskRegistry
		step: number
		brainDir: string
	}
): Promise<AntigravityToolResult> {
	const startedAt = new Date().toISOString()
	try {
		let rawOutput = ""
		if (name === "read_file") {
			rawOutput = await runReadFile(args, opts.env)
		} else if (name === "write_file") {
			rawOutput = await runWriteFile(args, opts.env)
		} else if (name === "edit_file") {
			rawOutput = await runEditFile(args, opts.env)
		} else if (name === "run_command") {
			rawOutput = await runCommandTool(args, opts.env, opts.tasks)
		} else if (name === "manage_task") {
			rawOutput = runManageTask(args, opts.tasks)
		} else if (name === "schedule") {
			rawOutput = runSchedule(args, opts.tasks)
		} else if (name === "ask_question") {
			rawOutput = "User question recorded; awaiting response."
		} else if (name === "search_web") {
			const queryText = typeof args.query === "string" ? args.query : ""
			rawOutput = `Web search is not configured for query: ${queryText}`
		} else {
			throw new Error(`Unsupported antigravity tool: ${name}`)
		}
		const completedAt = new Date().toISOString()
		const formatted = await formatStepOutput(rawOutput, startedAt, completedAt, opts.step, opts.brainDir, opts.env)
		return { responseKey: "output", body: formatted, isError: false }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { responseKey: "error", body: message, isError: true }
	}
}

export { executeAntigravityTool, loadAntigravityToolDeclarations, TRUNCATION_LIMIT_BYTES }
export type { AntigravityToolResult }
