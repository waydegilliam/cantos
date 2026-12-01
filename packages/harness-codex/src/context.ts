/** Snapshot of Codex runtime environment and AGENTS.md instructions visible to the model. */
interface CodexContextSnapshot {
	cwd: string
	shell: string
	currentDate: string
	timezone: string
	agentsMd?: string
}

const ENV_FIELD_KEYS = [
	["cwd", "cwd"],
	["shell", "shell"],
	["currentDate", "current_date"],
	["timezone", "timezone"]
] as const

function renderEnvironmentXml(fields: Partial<Omit<CodexContextSnapshot, "agentsMd">>): string {
	const lines = ["<environment_context>"]
	for (const [prop, tag] of ENV_FIELD_KEYS) {
		const value = fields[prop]
		if (value !== undefined) {
			lines.push(`  <${tag}>${value}</${tag}>`)
		}
	}
	lines.push("</environment_context>")
	return lines.join("\n")
}

function renderAgentsMd(cwd: string, text: string): string {
	return `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`
}

/**
 * Captures the current runtime environment and `AGENTS.md` snapshot for a turn.
 *
 * Supplies `cwd`, `shell`, `currentDate`, and `timezone` in the exact shape
 * Codex CLI injects so diffing across turns can detect environment drift.
 */
function captureCodexContext(cwd: string, agentsMd?: string): CodexContextSnapshot {
	const currentDate = new Date().toISOString().slice(0, 10)
	const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
	const shell = process.env.SHELL ?? "/bin/sh"
	return { cwd, shell, currentDate, timezone, agentsMd }
}

function computeAgentsMdDiff(previous: CodexContextSnapshot, current: CodexContextSnapshot): string | undefined {
	if (previous.agentsMd === current.agentsMd) {
		return undefined
	}
	if (current.agentsMd !== undefined && current.agentsMd.length > 0) {
		return `These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n${renderAgentsMd(current.cwd, current.agentsMd)}`
	}
	return "The previously provided AGENTS.md instructions no longer apply."
}

function computeEnvDiff(
	previous: CodexContextSnapshot,
	current: CodexContextSnapshot
): Partial<Omit<CodexContextSnapshot, "agentsMd">> {
	const diff: Partial<Omit<CodexContextSnapshot, "agentsMd">> = {}
	for (const [prop] of ENV_FIELD_KEYS) {
		if (previous[prop] !== current[prop]) {
			diff[prop] = current[prop]
		}
	}
	return diff
}

function renderInitialContext(current: CodexContextSnapshot): string {
	const blocks: string[] = []
	if (current.agentsMd !== undefined && current.agentsMd.length > 0) {
		blocks.push(renderAgentsMd(current.cwd, current.agentsMd))
	}
	blocks.push(renderEnvironmentXml(current))
	return blocks.join("\n\n")
}

/**
 * Renders an initial context message or a minimal delta when environment changed.
 *
 * Emitting only changed `<environment_context>` fields or updated `AGENTS.md`
 * blocks on follow-up turns avoids mutating the prompt prefix and preserves
 * OpenAI prompt-cache hits.
 */
function computeCodexContextDelta(
	previous: CodexContextSnapshot | undefined,
	current: CodexContextSnapshot
): string | undefined {
	if (previous === undefined) {
		return renderInitialContext(current)
	}
	const blocks: string[] = []
	const agentsBlock = computeAgentsMdDiff(previous, current)
	if (agentsBlock !== undefined) {
		blocks.push(agentsBlock)
	}
	const envDiff = computeEnvDiff(previous, current)
	if (Object.keys(envDiff).length > 0) {
		blocks.push(renderEnvironmentXml(envDiff))
	}
	return blocks.length > 0 ? blocks.join("\n\n") : undefined
}

export { captureCodexContext, computeCodexContextDelta }
export type { CodexContextSnapshot }
