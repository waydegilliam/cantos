import { z } from "zod"

import type { Provider } from "./provider.ts"

const ModelThinkingLevel = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ModelThinkingLevel = z.infer<typeof ModelThinkingLevel>

const MODEL_DEFAULTS = {
	claude: ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"]
} as const satisfies Readonly<Record<Provider, readonly [string, ...string[]]>>

const ModelId = z.enum([...MODEL_DEFAULTS.claude, ...MODEL_DEFAULTS.codex])
type ModelId = z.infer<typeof ModelId>

export { MODEL_DEFAULTS, ModelId, ModelThinkingLevel }
