/** Snapshot of Codex runtime environment and AGENTS.md instructions visible to the model. */
interface CodexContextSnapshot {
	cwd: string
	shell: string
	currentDate: string
	timezone: string
	agentsMd?: string
}

function renderEnvironmentXml(fields: {
	cwd?: string
	shell?: string
	currentDate?: string
	timezone?: string
}): string {
	const lines = ["<environment_context>"]
	if (fields.cwd !== undefined) {
		lines.push(`  <cwd>${fields.cwd}</cwd>`)
	}
	if (fields.shell !== undefined) {
		lines.push(`  <shell>${fields.shell}</shell>`)
	}
	if (fields.currentDate !== undefined) {
		lines.push(`  <current_date>${fields.currentDate}</current_date>`)
	}
	if (fields.timezone !== undefined) {
		lines.push(`  <timezone>${fields.timezone}</timezone>`)
	}
	lines.push("</environment_context>")
	return lines.join("\n")
}

function renderAgentsMd(cwd: string, text: string): string {
	return `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`
}

/** Captures the current environment context snapshot for a turn. */
function captureCodexContext(cwd: string, agentsMd?: string): CodexContextSnapshot {
	const now = new Date()
	const currentDate = now.toISOString().slice(0, 10)
	const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
	const shell = process.env.SHELL ?? "/bin/sh"
	return { cwd, shell, currentDate, timezone, agentsMd }
}

/** Emits a full context message on first turn or a minimal diff message when environment/AGENTS.md changed. */
function computeCodexContextDelta(
	previous: CodexContextSnapshot | undefined,
	current: CodexContextSnapshot
): string | undefined {
	const blocks: string[] = []

	if (previous === undefined) {
		if (current.agentsMd !== undefined && current.agentsMd.length > 0) {
			blocks.push(renderAgentsMd(current.cwd, current.agentsMd))
		}
		blocks.push(renderEnvironmentXml(current))
		return blocks.join("\n\n")
	}

	if (previous.agentsMd !== current.agentsMd) {
		if (current.agentsMd !== undefined && current.agentsMd.length > 0) {
			blocks.push(
				`These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n${renderAgentsMd(current.cwd, current.agentsMd)}`
			)
		} else {
			blocks.push("The previously provided AGENTS.md instructions no longer apply.")
		}
	}

	const envDiff: { cwd?: string; shell?: string; currentDate?: string; timezone?: string } = {}
	if (previous.cwd !== current.cwd) {
		envDiff.cwd = current.cwd
	}
	if (previous.shell !== current.shell) {
		envDiff.shell = current.shell
	}
	if (previous.currentDate !== current.currentDate) {
		envDiff.currentDate = current.currentDate
	}
	if (previous.timezone !== current.timezone) {
		envDiff.timezone = current.timezone
	}
	if (Object.keys(envDiff).length > 0) {
		blocks.push(renderEnvironmentXml(envDiff))
	}

	return blocks.length > 0 ? blocks.join("\n\n") : undefined
}

export { captureCodexContext, computeCodexContextDelta }
export type { CodexContextSnapshot }
