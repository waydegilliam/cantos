import { readFileSync } from "node:fs"
import { join } from "node:path"

const PROMPTS_DIR = join(import.meta.dirname, "../prompts")
const LOGS_TEMPLATE = "<appDataDir>/brain/<conversation-id>/.system_generated/logs"

const EFFICIENCY_REMINDER =
	"<SYSTEM_MESSAGE>\nYou have made single tool calls in consecutive rounds. When operations are independent, batch multiple tool calls in a single turn to minimize round-trips.\n</SYSTEM_MESSAGE>"

let cachedSystemTemplate: string | undefined
let cachedSkillsTemplate: string | undefined
let cachedCompactionPrompt: string | undefined

function loadSystemTemplate(): string {
	cachedSystemTemplate ??= readFileSync(join(PROMPTS_DIR, "system.md"), "utf8")
	return cachedSystemTemplate
}

function loadSkillsTemplate(): string {
	cachedSkillsTemplate ??= readFileSync(join(PROMPTS_DIR, "skills.md"), "utf8")
	return cachedSkillsTemplate
}

/** Loads the pinned agy compaction prompt. */
function loadAntigravityCompactionPrompt(): string {
	cachedCompactionPrompt ??= readFileSync(join(PROMPTS_DIR, "compaction.md"), "utf8")
	return cachedCompactionPrompt
}

interface AntigravityPromptEnvironment {
	os: string
	workspace: string
	appDataDir: string
	conversationId: string
	skills?: readonly { name: string; path: string; description: string }[]
	extraInstructions?: string
}

/** Renders agy's system instruction with workspace, OS, appDataDir, conversationId, and skills. */
function renderAntigravitySystemPrompt(env: AntigravityPromptEnvironment): string {
	const skillsBlock =
		env.skills !== undefined && env.skills.length > 0
			? loadSkillsTemplate().replace(
					"{{skill_list}}",
					env.skills.map((skill) => `- ${skill.name} (${skill.path}): ${skill.description}`).join("\n")
				)
			: ""

	const artifactDir = join(env.appDataDir, "brain", env.conversationId)
	const rendered = loadSystemTemplate()
		.replaceAll("{{skills}}", skillsBlock)
		.replaceAll("{{os}}", env.os)
		.replaceAll("{{workspaces}}", `- ${env.workspace}`)
		.replaceAll("{{cwd}}", env.workspace)
		.replaceAll("{{app_data}}", env.appDataDir)
		.replaceAll("{{conversation_id}}", env.conversationId)
		.replaceAll("{{artifact_dir}}", artifactDir)

	if (env.extraInstructions !== undefined && env.extraInstructions.trim().length > 0) {
		return `${rendered}\n${env.extraInstructions.trim()}`
	}
	return rendered
}

/** Wraps a user prompt in agy's <USER_REQUEST>, <ADDITIONAL_METADATA>, and optional first-turn <USER_SETTINGS_CHANGE>. */
function formatUserTurn(text: string, localTime: string, modelSelectionDisplay?: string): string {
	let out = `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${localTime}.\n</ADDITIONAL_METADATA>`
	if (modelSelectionDisplay !== undefined) {
		out += `\n<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to ${modelSelectionDisplay}. No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.\n</USER_SETTINGS_CHANGE>`
	}
	return out
}

/** Formats a <CONTEXT_SUMMARY> turn after compaction, mirroring agy's layout. */
function formatContextSummary(opts: {
	generatedAt: string
	requests: readonly string[]
	summary: string
	runningTasks?: readonly string[]
}): string {
	const numberedRequests = opts.requests.map((req, idx) => `${idx + 1}. ${req}`).join("\n")
	let out = `<CONTEXT_SUMMARY>\nThe following is a summary of the conversation history that has been truncated to fit within the context window:\n\nThis summary was generated at ${opts.generatedAt}.\n\n# User Requests\nThe following were the most recent user requests in chronological order:\n${numberedRequests}\n\n# Previous Session Summary:\n${opts.summary}\n`
	if (opts.runningTasks !== undefined && opts.runningTasks.length > 0) {
		out += `\n# Running Background Tasks\nThe following background tasks were still running when this summary was generated:\n${opts.runningTasks.join("\n")}\n`
	}
	out += `\n# Conversation Logs\nStart with the compact transcript; if a step has \`truncated_fields\`, read only that specific line in \`transcript_full.jsonl\`:\n- \`${LOGS_TEMPLATE}/transcript.jsonl\`\n- \`${LOGS_TEMPLATE}/transcript_full.jsonl\`\n</CONTEXT_SUMMARY>`
	return out
}

export {
	EFFICIENCY_REMINDER,
	formatContextSummary,
	formatUserTurn,
	loadAntigravityCompactionPrompt,
	renderAntigravitySystemPrompt
}
export type { AntigravityPromptEnvironment }
