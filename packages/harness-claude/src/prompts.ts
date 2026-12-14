import type { SystemBlock } from "#/client/subscription-wire.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

const SYSTEM_JSON_PATH = join(import.meta.dirname, "../prompts/claude-code-system.json")
const BASH_FIRST_JSON_PATH = join(import.meta.dirname, "../prompts/bash-first.json")
const OPUS_5_5_PARAGRAPH = "\n\nDo build original games,"

const SystemBlockSchema = z.object({
	type: z.literal("text"),
	text: z.string(),
	cache_control: z
		.object({
			type: z.literal("ephemeral")
		})
		.optional()
})

const BashFirstSchema = z.object({
	bypass: z.string(),
	dedicated_tools: z.string(),
	models: z.array(
		z.object({
			model: z.string(),
			steer: z.string()
		})
	)
})

type BashFirstConfig = z.infer<typeof BashFirstSchema>

const cache: { systemBlocks?: SystemBlock[]; bashFirst?: BashFirstConfig } = {}

function matchesModelId(model: string, prefix: string): boolean {
	if (model === prefix) {
		return true
	}
	if (!model.startsWith(`${prefix}-`)) {
		return false
	}
	const suffix = model.slice(prefix.length + 1)
	return /^\d{8}$/u.test(suffix)
}

function stripParagraphStartingWith(text: string, marker: string): string {
	const start = text.indexOf(marker)
	if (start === -1) {
		return text
	}
	const nextBreak = text.indexOf("\n\n", start + 2)
	const end = nextBreak === -1 ? text.length : nextBreak
	return `${text.slice(0, start)}${text.slice(end)}`
}

/** Loads and caches the pinned upstream bash-first bypass configuration. */
function getBashFirstConfig(): BashFirstConfig {
	cache.bashFirst ??= BashFirstSchema.parse(JSON.parse(readFileSync(BASH_FIRST_JSON_PATH, "utf8")))
	return cache.bashFirst
}

/** Returns the upstream bypass-permissions Bash steer text for models configured in `bash-first.json`. */
function getBashFirstSteer(model: string): string | undefined {
	const config = getBashFirstConfig()
	const entry = config.models.find((item) => matchesModelId(model, item.model))
	return entry === undefined ? undefined : `${config.bypass}${entry.steer}`
}

/**
 * Builds the pinned static Claude Code system prompt blocks for `model`.
 *
 * Keeps the static `system` array identical to upstream Claude Code (moving
 * dynamic `# Environment` details into a mid-conversation `role: "system"`
 * message) and omits the Opus-5.5-only trailing paragraph for other models.
 */
function buildClaudeSystemBlocks(model = "claude-opus-5-5"): SystemBlock[] {
	cache.systemBlocks ??= z.array(SystemBlockSchema).parse(JSON.parse(readFileSync(SYSTEM_JSON_PATH, "utf8")))
	const blocks = structuredClone(cache.systemBlocks)
	const last = blocks.at(-1)
	if (last !== undefined && !matchesModelId(model, "claude-opus-5-5")) {
		last.text = stripParagraphStartingWith(last.text, OPUS_5_5_PARAGRAPH)
	}
	return blocks
}

export { buildClaudeSystemBlocks, getBashFirstConfig, getBashFirstSteer }
