import { z } from "zod"

import type { Provider } from "./provider.ts"

/** Configurable reasoning/thinking effort level. */
const ModelThinkingLevel = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ModelThinkingLevel = z.infer<typeof ModelThinkingLevel>

const DEFAULT_MODELS = {
	claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"]
} as const satisfies Readonly<Record<Provider, readonly [string, ...string[]]>>

/** Supported model identifiers across all providers. */
const ModelId = z.enum([...DEFAULT_MODELS.claude, ...DEFAULT_MODELS.codex])
type ModelId = z.infer<typeof ModelId>

export { DEFAULT_MODELS, ModelId, ModelThinkingLevel }
