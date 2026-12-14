import type { SystemBlock } from "#/client/subscription-wire.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

const SYSTEM_JSON_PATH = join(import.meta.dirname, "../prompts/claude-code-system.json")
const MODEL_SYSTEMS_JSON_PATH = join(import.meta.dirname, "../prompts/model-systems.json")
const BASH_FIRST_JSON_PATH = join(import.meta.dirname, "../prompts/bash-first.json")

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

const cache: {
	systemBlocks?: SystemBlock[]
	modelSystems?: Record<string, SystemBlock[]>
	bashFirst?: BashFirstConfig
} = {}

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
 * Keeps the static `system` array byte-for-byte identical to upstream Claude Code
 * across every supported Claude 5 model (Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5),
 * moving dynamic `# Environment` details into a mid-conversation `role: "system"` message.
 */
function buildClaudeSystemBlocks(model = "claude-opus-5-5"): SystemBlock[] {
	cache.systemBlocks ??= z.array(SystemBlockSchema).parse(JSON.parse(readFileSync(SYSTEM_JSON_PATH, "utf8")))
	cache.modelSystems ??= ModelSystemsSchema.parse(JSON.parse(readFileSync(MODEL_SYSTEMS_JSON_PATH, "utf8")))
	if (matchesModelId(model, "claude-opus-5-5")) {
		return structuredClone(cache.systemBlocks)
	}
	for (const [id, blocks] of Object.entries(cache.modelSystems)) {
		if (matchesModelId(model, id)) {
			return structuredClone(blocks)
		}
	}
	const fallback = cache.modelSystems["claude-sonnet-5-5"]
	return structuredClone(fallback ?? cache.systemBlocks)
}

export { buildClaudeSystemBlocks, getBashFirstConfig, getBashFirstSteer }
