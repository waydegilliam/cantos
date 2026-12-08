import { readFileSync } from "node:fs"
import { join } from "node:path"

const PROMPTS_DIR = join(import.meta.dirname, "../prompts")
const promptCache = new Map<string, string>()

function loadPromptFile(fileName: string): string {
	const cached = promptCache.get(fileName)
	if (cached !== undefined) {
		return cached
	}
	const content = readFileSync(join(PROMPTS_DIR, fileName), "utf8")
	promptCache.set(fileName, content)
	return content
}

const MODEL_PROMPT_FILES: Record<string, string> = {
	"gpt-6.2-sol": "sol-6.2.md",
	"gpt-6.2-astra": "sol-6.2.md",
	"gpt-6.1-sol": "sol.md",
	"gpt-6.1-terra": "sol.md",
	"gpt-6-astra": "astra.md",
	"gpt-6-luna": "luna.md"
}

/**
 * Resolves the pinned Codex base instruction prompt for a given model slug.
 *
 * Maps each supported model family to its model-specific upstream prompt
 * (`sol-6.2.md`, `sol.md`, `astra.md`, `luna.md`) and falls back to
 * `codex-unknown-model.md` so unrecognized slugs still get valid instructions.
 */
function loadCodexInstructions(model: string): string {
	return loadPromptFile(MODEL_PROMPT_FILES[model.toLowerCase()] ?? "codex-unknown-model.md")
}

/**
 * Returns the pinned Codex compaction prompt markdown.
 *
 * Keeps context-compaction instructions byte-identical to the captured upstream
 * Codex CLI release rather than drifting on hand-edited summaries.
 */
function loadCodexCompactPrompt(): string {
	return loadPromptFile("compact.md")
}

export { loadCodexCompactPrompt, loadCodexInstructions, PROMPTS_DIR }
