import type { SystemBlock } from "#/client/subscription-wire.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

const SYSTEM_JSON_PATH = join(import.meta.dirname, "../prompts/claude-code-system.json")

const SystemBlockSchema = z.object({
	type: z.literal("text"),
	text: z.string(),
	cache_control: z
		.object({
			type: z.literal("ephemeral")
		})
		.optional()
})

const cache: { systemBlocks?: SystemBlock[] } = {}

/**
 * Builds Claude Code system prompt blocks with environment context.
 *
 * Appends workspace directory and host platform as a trailing block so the
 * pinned upstream prefix retains prompt-cache hits.
 */
function buildClaudeSystemBlocks(workspaceDir: string): SystemBlock[] {
	cache.systemBlocks ??= z.array(SystemBlockSchema).parse(JSON.parse(readFileSync(SYSTEM_JSON_PATH, "utf8")))
	const blocks = structuredClone(cache.systemBlocks)
	if (workspaceDir.length > 0) {
		blocks.push({
			type: "text",
			text: `# Environment\nWorking directory: ${workspaceDir}\nPlatform: ${process.platform}`
		})
	}
	return blocks
}

export { buildClaudeSystemBlocks }
