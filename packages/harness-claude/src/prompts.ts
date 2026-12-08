import type { SystemBlock } from "#/client/subscription-wire.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

const SYSTEM_JSON_PATH = join(import.meta.dirname, "../prompts/claude-code-system.json")
const COMPACT_MD_PATH = join(import.meta.dirname, "../prompts/compact.md")
const UPSTREAM_MANIFEST_PATH = join(import.meta.dirname, "../prompts/upstream.json")

const SystemBlockSchema = z.object({
	type: z.literal("text"),
	text: z.string(),
	cache_control: z
		.object({
			type: z.literal("ephemeral"),
			ttl: z.string().optional()
		})
		.optional()
})

const cache: { systemBlocks?: SystemBlock[]; compactPrompt?: string } = {}

/**
 * Returns cloned pinned Claude Code upstream system prompt blocks.
 *
 * Clones cached entries so callers can append per-turn environment blocks or
 * strip headers during subscription wire encoding without mutating the cache.
 */
function loadUpstreamSystemBlocks(): SystemBlock[] {
	cache.systemBlocks ??= z.array(SystemBlockSchema).parse(JSON.parse(readFileSync(SYSTEM_JSON_PATH, "utf8")))
	return cache.systemBlocks.map((block) => ({ ...block }))
}

/**
 * Returns the pinned Claude Code compaction prompt markdown.
 *
 * Keeps context-compaction instructions byte-identical to the captured upstream
 * Claude Code release rather than drifting on hand-edited summaries.
 */
function loadCompactPrompt(): string {
	cache.compactPrompt ??= readFileSync(COMPACT_MD_PATH, "utf8")
	return cache.compactPrompt
}

/**
 * Builds Claude Code system prompt blocks with optional environment context.
 *
 * Appends workspace directory, host platform, and caller instructions as a
 * trailing block so the pinned upstream prefix retains prompt-cache hits.
 */
function buildClaudeSystemBlocks(opts: { workspaceDir?: string; extraInstructions?: string } = {}): SystemBlock[] {
	const blocks = loadUpstreamSystemBlocks()
	const envLines: string[] = []
	if (opts.workspaceDir !== undefined && opts.workspaceDir.length > 0) {
		envLines.push(`Working directory: ${opts.workspaceDir}`, `Platform: ${process.platform}`)
	}
	if (opts.extraInstructions !== undefined && opts.extraInstructions.trim().length > 0) {
		envLines.push(opts.extraInstructions.trim())
	}
	if (envLines.length > 0) {
		blocks.push({ type: "text", text: `# Environment\n${envLines.join("\n")}` })
	}
	return blocks
}

export { buildClaudeSystemBlocks, loadCompactPrompt, loadUpstreamSystemBlocks, UPSTREAM_MANIFEST_PATH }
