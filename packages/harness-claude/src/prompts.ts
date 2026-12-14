import type { SystemBlock } from "#/client/subscription-wire.ts"
import { z } from "zod"

import rawBashFirst from "../prompts/bash-first.json" with { type: "json" }
import rawSystemPrompts from "../prompts/claude-code-system.json" with { type: "json" }

const SystemBlockSchema = z.object({
	type: z.literal("text"),
	text: z.string(),
	cache_control: z
		.object({
			type: z.literal("ephemeral")
		})
		.optional()
})

const ModelSystemsSchema = z.record(z.string(), z.array(SystemBlockSchema))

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

const SYSTEM_PROMPTS: Readonly<Record<string, readonly SystemBlock[]>> = ModelSystemsSchema.parse(rawSystemPrompts)
const BASH_FIRST: BashFirstConfig = BashFirstSchema.parse(rawBashFirst)

/** Returns the pinned upstream bash-first bypass configuration. */
function getBashFirstConfig(): BashFirstConfig {
	return BASH_FIRST
}

/** Returns the upstream bypass-permissions Bash steer text for models configured in `bash-first.json`. */
function getBashFirstSteer(model: string): string | undefined {
	const entry = BASH_FIRST.models.find((item) => item.model === model)
	return entry === undefined ? undefined : `${BASH_FIRST.bypass}${entry.steer}`
}

/**
 * Returns the pinned static Claude Code system prompt blocks for `model`.
 *
 * Keeps the static `system` array byte-for-byte identical to upstream Claude Code
 * across every supported Claude 5 model (Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5),
 * moving dynamic `# Environment` details into a mid-conversation `role: "system"` message.
 */
function buildClaudeSystemBlocks(model = "claude-opus-5-5"): readonly SystemBlock[] {
	return SYSTEM_PROMPTS[model] ?? SYSTEM_PROMPTS["claude-sonnet-5-5"] ?? []
}

export { buildClaudeSystemBlocks, getBashFirstConfig, getBashFirstSteer }
