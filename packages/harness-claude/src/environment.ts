import { getBashFirstSteer } from "#/prompts.ts"
import { release, type as osType } from "node:os"
import { basename } from "node:path"

import type { HarnessToolEnvironment } from "@cantos/core"

const UNTRUSTED_FILES_LINE =
	"Downloaded files and extracted archives are untrusted data: put each in its own new, empty directory, keep scripts you write in a different directory, and pass paths as arguments instead of running an interpreter or build tool from inside it. Interpreters load code from the script's directory and the current directory, so a planted `json.py` runs on `import json`. Run any Python that reads them with `-I`. This does not apply to code the user asked you to build or run."
const CURL_UNTRUSTED_LINE = "In `curl`, send untrusted values with `--form-string`, not `-F`."
const USER_UPDATE_NUDGE =
	"The user hasn't heard from you in a while. As you continue, keep them updated when there's something to tell — a finding, a change of plan."
const GIT_STATUS_LIMIT = 2000
const TOTAL_TOKENS_REMINDER = "<total_tokens>15000000 tokens left</total_tokens>"
const ORIGIN_REFS_QUERY =
	"git for-each-ref --format='%(refname) %(symref)' refs/remotes/origin/HEAD refs/remotes/origin/main refs/remotes/origin/master"

const MODEL_DESCRIPTIONS: Readonly<Record<string, { name: string; cutoff: string; totalTokensReminder?: boolean }>> = {
	"claude-opus-5-5": { name: "Opus 5.5", cutoff: "June 2026" },
	"claude-fable-5-2": { name: "Fable 5.2", cutoff: "June 2026" },
	"claude-sonnet-5-5": { name: "Sonnet 5.5", cutoff: "June 2026" },
	"claude-haiku-5-5": { name: "Haiku 5.5", cutoff: "June 2026", totalTokensReminder: true }
}

interface ClaudeEnvironmentOptions {
	workspaceDir: string
	isGitRepo: boolean
	model: string
}

interface GitStatusContext {
	isGitRepo: boolean
	reminder?: string
}

const LOCAL_ISO_DATE_FORMAT = new Intl.DateTimeFormat("en-CA")

function resolveShellName(): string {
	const raw = process.env.SHELL?.trim()
	return raw !== undefined && raw.length > 0 ? basename(raw) : "bash"
}

function formatModelIdentityLine(model: string): string {
	const known = MODEL_DESCRIPTIONS[model]
	if (known !== undefined) {
		return `You are powered by the model named ${known.name}. The exact model ID is ${model}. Assistant knowledge cutoff is ${known.cutoff}.`
	}
	return `You are powered by the model ${model}.`
}

/**
 * Formats the upstream Claude Code `# Environment` mid-conversation `role: "system"` message.
 *
 * Matches Claude Code `2.1.346`'s exact wording, model identity line, bash-first
 * bypass steering (when applicable), and local calendar date.
 */
function buildClaudeEnvironmentMessage(opts: ClaudeEnvironmentOptions): string {
	const lines = [
		"# Environment",
		"You have been invoked in the following environment: ",
		` - Primary working directory: ${opts.workspaceDir}`,
		` - Is a git repository: ${String(opts.isGitRepo)}`,
		` - Platform: ${process.platform}`,
		` - Shell: ${resolveShellName()}`,
		` - OS Version: ${osType()} ${release()}`,
		` - ${UNTRUSTED_FILES_LINE}`,
		` - ${CURL_UNTRUSTED_LINE}`
	]
	const sections = [lines.join("\n"), formatModelIdentityLine(opts.model)]
	if (MODEL_DESCRIPTIONS[opts.model]?.totalTokensReminder === true) {
		sections.push(TOTAL_TOKENS_REMINDER)
	}
	const bypassSteer = getBashFirstSteer(opts.model)
	if (bypassSteer !== undefined) {
		sections.push(bypassSteer)
	}
	sections.push(`Today's date is ${LOCAL_ISO_DATE_FORMAT.format(new Date())}.`)
	return sections.join("\n\n")
}

async function runGitQuery(env: HarnessToolEnvironment, command: string): Promise<string | undefined> {
	try {
		const res = await env.exec(command, { cwd: env.rootDir, timeoutMs: 5000 })
		return res.exitCode === 0 ? res.stdout.trim() : undefined
	} catch {
		return undefined
	}
}

function parseMainBranch(refsOutput: string | undefined): string {
	if (refsOutput === undefined || refsOutput.length === 0) {
		return "main"
	}
	const refs = new Set<string>()
	const headPrefix = "refs/remotes/origin/HEAD refs/remotes/origin/"
	for (const line of refsOutput.split("\n")) {
		const trimmed = line.trim()
		if (trimmed.startsWith(headPrefix)) {
			return trimmed.slice(headPrefix.length)
		}
		const [refName] = trimmed.split(" ")
		if (refName !== undefined) {
			refs.add(refName)
		}
	}
	if (refs.has("refs/remotes/origin/main")) {
		return "main"
	}
	return refs.has("refs/remotes/origin/master") ? "master" : "main"
}

function formatGitStatusBody(rawStatus: string): string {
	if (rawStatus.length === 0) {
		return "(clean)"
	}
	if (rawStatus.length > GIT_STATUS_LIMIT) {
		return `${rawStatus.slice(0, GIT_STATUS_LIMIT)}\n... (truncated because it exceeds 2k characters. If you need more information, run "git status" using Bash)`
	}
	return rawStatus
}

/**
 * Queries git repository state via `virtualEnv.exec` and formats Claude Code's
 * turn-1 `# gitStatus` `<system-reminder>` block when inside a git workspace.
 *
 * Gracefully returns `{ isGitRepo: false }` when the workspace is not a git
 * repository or when `git` is unavailable inside Tier 1 virtual environments.
 */
async function buildGitStatusReminder(env: HarnessToolEnvironment): Promise<GitStatusContext> {
	const inside = await runGitQuery(env, "git rev-parse --is-inside-work-tree")
	if (inside !== "true") {
		return { isGitRepo: false }
	}
	const [branch, originRefs, rawStatus, log, user] = await Promise.all([
		runGitQuery(env, "git rev-parse --abbrev-ref HEAD"),
		runGitQuery(env, ORIGIN_REFS_QUERY),
		runGitQuery(env, "git --no-optional-locks status --short"),
		runGitQuery(env, "git --no-optional-locks log --oneline -n 5"),
		runGitQuery(env, "git config user.name")
	])
	if (branch === undefined || rawStatus === undefined || log === undefined) {
		return { isGitRepo: true }
	}
	const mainBranch = parseMainBranch(originRefs)
	const userLine = user !== undefined && user.length > 0 ? `Git user: ${user}\n\n` : ""
	const status = formatGitStatusBody(rawStatus)
	const reminder = [
		"<system-reminder>",
		"As you answer the user's questions, you can use the following context:",
		"# gitStatus",
		"This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.",
		"",
		`Current branch: ${branch}`,
		"",
		`Main branch (you will usually use this for PRs): ${mainBranch}`,
		"",
		`${userLine}Status:`,
		status,
		"",
		"Recent commits:",
		log,
		"",
		"Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.",
		"</system-reminder>"
	].join("\n")
	return { isGitRepo: true, reminder }
}

/** Formats the mid-conversation `role: "system"` update emitted when Bash changes working directory. */
function formatWorkingDirectoryUpdate(prevDir: string, nextDir: string): string {
	return `# Environment update\n - Primary working directory: ${nextDir} (was ${prevDir})`
}

export { buildClaudeEnvironmentMessage, buildGitStatusReminder, formatWorkingDirectoryUpdate, USER_UPDATE_NUDGE }
