import type { SystemBlock } from "#/client/subscription-wire.ts"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { z } from "zod"

const SYSTEM_JSON_PATH = fileURLToPath(new URL("../prompts/claude-code-system.json", import.meta.url))
const COMPACT_MD_PATH = fileURLToPath(new URL("../prompts/compact.md", import.meta.url))
const UPSTREAM_MANIFEST_PATH = fileURLToPath(new URL("../prompts/upstream.json", import.meta.url))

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

/** Returns cloned pinned Claude Code upstream system prompt blocks. */
function loadUpstreamSystemBlocks(): SystemBlock[] {
	cache.systemBlocks ??= z.array(SystemBlockSchema).parse(JSON.parse(readFileSync(SYSTEM_JSON_PATH, "utf8")))
	return cache.systemBlocks.map((block) => ({ ...block }))
}

/** Returns the pinned Claude compaction prompt. */
function loadCompactPrompt(): string {
	cache.compactPrompt ??= readFileSync(COMPACT_MD_PATH, "utf8")
	return cache.compactPrompt
}

/** Builds Claude Code system blocks with optional environment context appended. */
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
