import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import type { SystemBlock } from "#/client/subscription-wire.ts"

const SYSTEM_JSON_PATH = fileURLToPath(new URL("../prompts/claude-code-system.json", import.meta.url))
const COMPACT_MD_PATH = fileURLToPath(new URL("../prompts/compact.md", import.meta.url))
const UPSTREAM_MANIFEST_PATH = fileURLToPath(new URL("../prompts/upstream.json", import.meta.url))

let cachedSystemBlocks: SystemBlock[] | undefined
let cachedCompactPrompt: string | undefined

/** Returns cloned pinned Claude Code upstream system prompt blocks. */
function loadUpstreamSystemBlocks(): SystemBlock[] {
	if (cachedSystemBlocks === undefined) {
		const raw = readFileSync(SYSTEM_JSON_PATH, "utf8")
		cachedSystemBlocks = JSON.parse(raw) as SystemBlock[]
	}
	const out: SystemBlock[] = []
	for (const block of cachedSystemBlocks) {
		out.push({ ...block })
	}
	return out
}

/** Returns the pinned Claude compaction prompt. */
function loadCompactPrompt(): string {
	cachedCompactPrompt ??= readFileSync(COMPACT_MD_PATH, "utf8")
	return cachedCompactPrompt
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
