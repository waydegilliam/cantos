import { z } from "zod"

/** Supported emulated harness providers in Cantos. */
const ProviderKindSchema = z.enum(["claude", "codex"])
type ProviderKind = z.infer<typeof ProviderKindSchema>

/** Authentication mechanism for a connected provider account. */
const AccountAuthKindSchema = z.enum(["oauth", "api_key"])
type AccountAuthKind = z.infer<typeof AccountAuthKindSchema>

/** Configurable reasoning/thinking effort level. */
const ThinkingLevelSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>

/** Public account summary returned to the UI (never exposes secrets or tokens). */
const AccountSummarySchema = z.object({
	id: z.string(),
	provider: ProviderKindSchema,
	auth_kind: AccountAuthKindSchema,
	label: z.string(),
	email: z.string().optional(),
	external_account_id: z.string().optional(),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type AccountSummary = z.infer<typeof AccountSummarySchema>

const DEFAULT_MODELS: Readonly<Record<ProviderKind, readonly string[]>> = {
	claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-6", "claude-sonnet-4-6"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-luna"]
}

export { AccountAuthKindSchema, AccountSummarySchema, DEFAULT_MODELS, ProviderKindSchema, ThinkingLevelSchema }
export type { AccountAuthKind, AccountSummary, ProviderKind, ThinkingLevel }
