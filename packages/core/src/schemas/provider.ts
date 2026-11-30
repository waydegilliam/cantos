import { z } from "zod"

/** Supported emulated harness providers in Cantos. */
const ProviderIdSchema = z.enum(["claude", "codex"])
type ProviderId = z.infer<typeof ProviderIdSchema>

/** Authentication mechanism for a connected provider account. */
const AccountAuthKindSchema = z.enum(["oauth", "api_key"])
type AccountAuthKind = z.infer<typeof AccountAuthKindSchema>

/** Configurable reasoning/thinking effort level. */
const ThinkingLevelSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>

/** Public account summary returned to the UI (never exposes secrets or tokens). */
const AccountSummarySchema = z.object({
	id: z.string(),
	provider: ProviderIdSchema,
	auth_kind: AccountAuthKindSchema,
	label: z.string(),
	email: z.string().optional(),
	external_account_id: z.string().optional(),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type AccountSummary = z.infer<typeof AccountSummarySchema>

/** Token usage accounting for a single response turn. */
const ResponseUsageSchema = z.object({
	input_tokens: z.number().int().nonnegative().optional(),
	output_tokens: z.number().int().nonnegative().optional(),
	cached_tokens: z.number().int().nonnegative().optional(),
	reasoning_tokens: z.number().int().nonnegative().optional()
})
type ResponseUsage = z.infer<typeof ResponseUsageSchema>

const DEFAULT_MODELS: Readonly<Record<ProviderId, readonly string[]>> = {
	claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-6", "claude-sonnet-4-6"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-luna"]
}

export {
	AccountAuthKindSchema,
	AccountSummarySchema,
	DEFAULT_MODELS,
	ProviderIdSchema,
	ResponseUsageSchema,
	ThinkingLevelSchema
}
export type { AccountAuthKind, AccountSummary, ProviderId, ResponseUsage, ThinkingLevel }
