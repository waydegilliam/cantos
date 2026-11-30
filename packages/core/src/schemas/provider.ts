import { z } from "zod"

/** Supported emulated harness providers in Cantos. */
const Provider = z.enum(["claude", "codex"])
type Provider = z.infer<typeof Provider>

/** Authentication mechanism for a connected provider account. */
const ProviderAuthType = z.enum(["oauth", "api_key"])
type ProviderAuthType = z.infer<typeof ProviderAuthType>

/** Public account summary returned to the UI (never exposes secrets or tokens). */
const ProviderAccount = z.object({
	id: z.string(),
	provider: Provider,
	provider_account_id: z.string().optional(),
	auth_type: ProviderAuthType,
	label: z.string(),
	email: z.string().optional(),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type ProviderAccount = z.infer<typeof ProviderAccount>

/** Configurable reasoning/thinking effort level. */
const ThinkingLevel = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ThinkingLevel = z.infer<typeof ThinkingLevel>

const DEFAULT_MODELS = {
	claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"]
} as const satisfies Readonly<Record<Provider, readonly [string, ...string[]]>>

/** Supported model identifiers across all providers. */
const ModelId = z.enum([...DEFAULT_MODELS.claude, ...DEFAULT_MODELS.codex])
type ModelId = z.infer<typeof ModelId>

export { Provider, ProviderAuthType, ProviderAccount, DEFAULT_MODELS, ModelId, ThinkingLevel }
