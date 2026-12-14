import type { ClaudeToolDefinition } from "#/client/messages.ts"
import { getBashFirstConfig, getBashFirstSteer } from "#/prompts.ts"
import { hash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { z } from "zod"

import type { HarnessToolEnvironment } from "@cantos/core"
import type { BackgroundTaskRegistry } from "@cantos/harness-runtime"

const UPSTREAM_TOOLS_PATH = join(import.meta.dirname, "../../tools/upstream.json")
const DEFAULT_NATIVE_TOOLS = new Set(["Bash", "Read", "Edit", "Write"])
const MAX_OUTPUT_CHARS = 30_000
const DEFAULT_BASH_TIMEOUT_MS = 120_000
const MAX_FOREGROUND_TIMEOUT_MS = 600_000
const DEFAULT_BACKGROUND_TIMEOUT_MS = 600_000
const MAX_BACKGROUND_TIMEOUT_MS = 7_200_000
const FILE_STATE_CURRENT_SUFFIX = " (file state is current in your context — no need to Read it back)"
const BASH_INTRO_LINE = "Executes a bash command and returns its output."
const BASH_OUTPUT_BULLET = "\n- Command output is displayed to you, not reliably to the user."
const DARWIN_BASH_HEREDOC_PARAGRAPH =
	"\n\nThis tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `\"$(cat <<'EOF' … EOF)\"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\\''`."
const DARWIN_BASH_CONTAINERS_BULLET =
	"\n- `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/Group Containers` (other apps' data) unless its own arguments name one, so a plain search from above says nothing about them. This is no safeguard: `find -exec`, `-delete`, `-print0`, `grep -Z`, `--null` and others still go in."

const ClaudeToolDefinitionSchema = z.object({
	name: z.string(),
	description: z.string(),
	input_schema: z.record(z.string(), z.unknown())
})

const cache: { upstreamTools?: ClaudeToolDefinition[] } = {}

/** Per-turn Claude tool execution state tracking persistent Bash cwd and read/written file digests. */
interface ClaudeToolSessionState {
	cwd: string
	announcedCwd: string
	seenFiles: Map<string, string>
}

interface WorkingDirectoryChange {
	prev: string
	next: string
}

interface ClaudeToolExecResult {
	output: string
	isError: boolean
}

interface ClaudeToolCallInput {
	name: string
	input: Record<string, unknown>
}

interface ClaudeToolExecDeps {
	env: HarnessToolEnvironment
	tasks: BackgroundTaskRegistry
	session: ClaudeToolSessionState
}

/** Creates a fresh per-turn Claude tool session rooted at `rootDir`. */
function createClaudeToolSession(rootDir: string): ClaudeToolSessionState {
	return {
		cwd: rootDir,
		announcedCwd: rootDir,
		seenFiles: new Map()
	}
}

/**
 * Returns the working-directory transition if Bash moved `session.cwd` since the
 * last announcement, advancing `announcedCwd` so duplicate notices are never emitted.
 */
function consumeWorkingDirectoryUpdate(session: ClaudeToolSessionState): WorkingDirectoryChange | undefined {
	if (session.cwd === session.announcedCwd) {
		return undefined
	}
	const change: WorkingDirectoryChange = { prev: session.announcedCwd, next: session.cwd }
	session.announcedCwd = session.cwd
	return change
}

function formatBashDescription(
	baseDescription: string,
	dedicatedLine: string | undefined,
	platform: NodeJS.Platform
): string {
	let description = dedicatedLine === undefined ? baseDescription : baseDescription.replace(dedicatedLine, "")
	if (platform === "darwin") {
		description = description
			.replace(BASH_INTRO_LINE, `${BASH_INTRO_LINE}${DARWIN_BASH_HEREDOC_PARAGRAPH}`)
			.replace(BASH_OUTPUT_BULLET, `${DARWIN_BASH_CONTAINERS_BULLET}${BASH_OUTPUT_BULLET}`)
	}
	return description
}

/**
 * Selects the configured subset of native Claude Code tool definitions.
 *
 * Preserves the exact upstream catalog order, strips the dedicated-tools Bash
 * bullet on bash-first models (matching Claude Code bypass permissions mode),
 * injects macOS-only Bash notices on darwin (omitting them on Linux), and
 * returns shallow clones so schema-level parity and prompt caches stay stable.
 */
function getNativeClaudeTools(
	model = "claude-opus-5-5",
	platform: NodeJS.Platform = process.platform
): ClaudeToolDefinition[] {
	cache.upstreamTools ??= z
		.array(ClaudeToolDefinitionSchema)
		.parse(JSON.parse(readFileSync(UPSTREAM_TOOLS_PATH, "utf8")))
	const isBashFirst = getBashFirstSteer(model) !== undefined
	const dedicatedLine = isBashFirst ? `\n${getBashFirstConfig().dedicated_tools}` : undefined
	const selected: ClaudeToolDefinition[] = []
	for (const tool of cache.upstreamTools) {
		if (DEFAULT_NATIVE_TOOLS.has(tool.name)) {
			const description =
				tool.name === "Bash"
					? formatBashDescription(tool.description, dedicatedLine, platform)
					: tool.description
			selected.push({ ...tool, description })
		}
	}
	return selected
}

function digestContent(content: string): string {
	return hash("sha256", content, "hex")
}

function wrapToolUseError(message: string): ClaudeToolExecResult {
	return { output: `<tool_use_error>${message}</tool_use_error>`, isError: true }
}

function truncateMiddle(text: string): string {
	if (text.length <= MAX_OUTPUT_CHARS) {
		return text
	}
	const half = Math.floor(MAX_OUTPUT_CHARS / 2)
	const omitted = text.length - MAX_OUTPUT_CHARS
	return `${text.slice(0, half)}\n... [${omitted} characters truncated] ...\n${text.slice(-half)}`
}

function withoutEmptyLines(text: string): string {
	const lines = text.split("\n")
	const start = lines.findIndex((line) => line.trim().length > 0)
	if (start === -1) {
		return ""
	}
	return lines.slice(start).join("\n").trimEnd()
}

function resolvePath(env: HarnessToolEnvironment, rawPath: string): string {
	return resolve(env.rootDir, rawPath)
}

function isInsideRoot(rootDir: string, candidate: string): boolean {
	const rel = relative(rootDir, candidate)
	return rel.length === 0 || (!rel.startsWith("..") && !isAbsolute(rel))
}

function wrapCommandWithCwdSentinel(command: string, token: string): string {
	return `{\n${command}\n}\n__cantos_ec=$?\nif [ "$__cantos_ec" -eq 0 ]; then printf '\\n${token}%s\\n' "$PWD"; fi\nexit "$__cantos_ec"`
}

function extractSentinelCwd(stdout: string, token: string): { stdout: string; reportedCwd?: string } {
	const markerIndex = stdout.lastIndexOf(token)
	if (markerIndex === -1) {
		return { stdout }
	}
	const valueStart = markerIndex + token.length
	const lineEnd = stdout.indexOf("\n", valueStart)
	const reportedCwd = (lineEnd === -1 ? stdout.slice(valueStart) : stdout.slice(valueStart, lineEnd)).trim()
	const prefixEnd = markerIndex > 0 && stdout[markerIndex - 1] === "\n" ? markerIndex - 1 : markerIndex
	const trailing = lineEnd === -1 ? "" : stdout.slice(lineEnd + 1)
	return {
		stdout: `${stdout.slice(0, prefixEnd)}${trailing}`,
		reportedCwd: reportedCwd.length > 0 ? reportedCwd : undefined
	}
}

function resolveBashTimeout(rawTimeout: unknown, forceBackground: boolean): number {
	const fallback = forceBackground ? DEFAULT_BACKGROUND_TIMEOUT_MS : DEFAULT_BASH_TIMEOUT_MS
	const maxTimeout = forceBackground ? MAX_BACKGROUND_TIMEOUT_MS : MAX_FOREGROUND_TIMEOUT_MS
	if (typeof rawTimeout === "number" && rawTimeout > 0) {
		return Math.min(rawTimeout, maxTimeout)
	}
	return fallback
}

async function runBash(input: Record<string, unknown>, deps: ClaudeToolExecDeps): Promise<ClaudeToolExecResult> {
	const command = typeof input.command === "string" ? input.command : ""
	if (command.trim().length === 0) {
		return wrapToolUseError("Bash requires a non-empty command string")
	}
	const forceBackground = input.run_in_background === true
	const timeoutMs = resolveBashTimeout(input.timeout, forceBackground)
	const sentinelToken = forceBackground ? undefined : `__CANTOS_CWD_${randomBytes(6).toString("hex")}__`
	const execCommand = sentinelToken === undefined ? command : wrapCommandWithCwdSentinel(command, sentinelToken)

	const started = await deps.tasks.runWithYield(deps.env, execCommand, {
		cwd: deps.session.cwd,
		timeoutMs,
		forceBackground,
		yieldAfterMs: forceBackground ? undefined : timeoutMs
	})
	if (!started.completed) {
		return { output: `Command moved to background as task ${started.taskId}.`, isError: false }
	}
	const { result } = started
	const extracted =
		sentinelToken === undefined ? { stdout: result.stdout } : extractSentinelCwd(result.stdout, sentinelToken)

	let resetNotice = ""
	if (result.exitCode === 0 && extracted.reportedCwd !== undefined) {
		if (isInsideRoot(deps.env.rootDir, extracted.reportedCwd)) {
			deps.session.cwd = extracted.reportedCwd
		} else {
			deps.session.cwd = deps.env.rootDir
			resetNotice = `Shell cwd was reset to ${deps.env.rootDir}`
		}
	}

	const cleanStdout = withoutEmptyLines(extracted.stdout)
	const cleanStderr = withoutEmptyLines(result.stderr)
	const parts = [result.exitCode === 0 ? "" : `Exit code ${result.exitCode}`, cleanStdout, cleanStderr, resetNotice]
		.filter((part) => part.length > 0)
		.join("\n")

	if (result.exitCode !== 0) {
		return { output: truncateMiddle(parts), isError: true }
	}
	return { output: truncateMiddle(parts.length > 0 ? parts : "(Bash completed with no output)"), isError: false }
}

async function runRead(input: Record<string, unknown>, deps: ClaudeToolExecDeps): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	if (filePath.length === 0) {
		return wrapToolUseError("Read requires file_path")
	}
	const resolved = resolvePath(deps.env, filePath)
	const content = await deps.env.readFile(resolved)
	if (content.length === 0) {
		deps.session.seenFiles.set(resolved, digestContent(content))
		return {
			output: "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
			isError: false
		}
	}
	const lines = content.split("\n")
	const offset = typeof input.offset === "number" && input.offset >= 1 ? Math.floor(input.offset) : 1
	const limit = typeof input.limit === "number" && input.limit >= 1 ? Math.floor(input.limit) : 2000
	if (offset > lines.length) {
		return {
			output: `<system-reminder>Warning: the file exists but is shorter than the provided offset (${offset}). The file has ${lines.length} lines.</system-reminder>`,
			isError: false
		}
	}
	if (offset === 1 && lines.length <= limit) {
		deps.session.seenFiles.set(resolved, digestContent(content))
	}
	const numbered = lines
		.slice(offset - 1, offset - 1 + limit)
		.map((line, idx) => `${offset + idx}\t${line}`)
		.join("\n")
	return { output: truncateMiddle(numbered), isError: false }
}

async function fileExists(env: HarnessToolEnvironment, resolved: string): Promise<boolean> {
	try {
		await env.readFile(resolved)
		return true
	} catch {
		return false
	}
}

async function runWrite(input: Record<string, unknown>, deps: ClaudeToolExecDeps): Promise<ClaudeToolExecResult> {
	const filePath = typeof input.file_path === "string" ? input.file_path : ""
	const content = typeof input.content === "string" ? input.content : undefined
	if (filePath.length === 0 || content === undefined) {
		return wrapToolUseError("Write requires file_path and content")
	}
	const resolved = resolvePath(deps.env, filePath)
	const existed = await fileExists(deps.env, resolved)
	await deps.env.writeFile(resolved, content)
	deps.session.seenFiles.set(resolved, digestContent(content))
	const message = existed
		? `The file ${resolved} has been updated successfully.${FILE_STATE_CURRENT_SUFFIX}`
		: `File created successfully at: ${resolved}${FILE_STATE_CURRENT_SUFFIX}`
	return { output: message, isError: false }
}

interface StringEditOptions {
	oldString: string
	newString: string
	replaceAll: boolean
}

interface ParsedEditInput extends StringEditOptions {
	filePath: string
}

function applyStringEdit(original: string, opts: StringEditOptions): { updated?: string; error?: string } {
	if (opts.oldString === opts.newString) {
		return { error: "No changes to make: old_string and new_string are exactly the same." }
	}
	if (opts.oldString.length === 0) {
		return original.trim().length > 0
			? { error: "Cannot create new file - file already exists." }
			: { updated: opts.newString }
	}
	const count = original.split(opts.oldString).length - 1
	if (count === 0) {
		return { error: `String to replace not found in file.\nString: ${opts.oldString}` }
	}
	if (!opts.replaceAll && count > 1) {
		return {
			error: `Found ${count} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${opts.oldString}`
		}
	}
	const updated = opts.replaceAll
		? original.replaceAll(opts.oldString, () => opts.newString)
		: original.replace(opts.oldString, () => opts.newString)
	return { updated }
}

function parseEditInput(input: Record<string, unknown>): ParsedEditInput | undefined {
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

async function runEdit(input: Record<string, unknown>, deps: ClaudeToolExecDeps): Promise<ClaudeToolExecResult> {
	const parsed = parseEditInput(input)
	if (parsed === undefined) {
		return wrapToolUseError("Edit requires file_path, old_string, and new_string")
	}
	const resolved = resolvePath(deps.env, parsed.filePath)
	const original = await deps.env.readFile(resolved)
	const edit = applyStringEdit(original, parsed)
	if (edit.updated === undefined) {
		return wrapToolUseError(edit.error ?? `Error updating ${resolved}`)
	}
	const isCurrent = deps.session.seenFiles.get(resolved) === digestContent(original)
	await deps.env.writeFile(resolved, edit.updated)
	if (isCurrent) {
		deps.session.seenFiles.set(resolved, digestContent(edit.updated))
	}
	const suffix = isCurrent ? FILE_STATE_CURRENT_SUFFIX : ""
	const message = parsed.replaceAll
		? `The file ${resolved} has been updated. All occurrences were successfully replaced.${suffix}`
		: `The file ${resolved} has been updated successfully.${suffix}`
	return { output: message, isError: false }
}

/**
 * Executes a native Claude Code tool call against `HarnessToolEnvironment`.
 *
 * Catches all execution errors and returns them as `{ output, isError: true }`
 * (wrapped in `<tool_use_error>` for file tools) so a failed shell command or
 * missing file feeds back to the model instead of aborting the response stream.
 */
async function executeClaudeTool(call: ClaudeToolCallInput, deps: ClaudeToolExecDeps): Promise<ClaudeToolExecResult> {
	try {
		if (call.name === "Bash") {
			return await runBash(call.input, deps)
		}
		if (call.name === "Read") {
			return await runRead(call.input, deps)
		}
		if (call.name === "Write") {
			return await runWrite(call.input, deps)
		}
		if (call.name === "Edit") {
			return await runEdit(call.input, deps)
		}
		return wrapToolUseError(`unsupported Claude tool ${call.name}`)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return call.name === "Bash"
			? { output: `Error executing Bash: ${message}`, isError: true }
			: wrapToolUseError(message)
	}
}

export { consumeWorkingDirectoryUpdate, createClaudeToolSession, executeClaudeTool, getNativeClaudeTools }
export type { ClaudeToolSessionState }
