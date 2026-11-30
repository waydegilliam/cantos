import { z } from "zod"

/** Supported emulated harness providers in Cantos. */
const ProviderKind = z.enum(["claude", "codex"])
type ProviderKind = z.infer<typeof ProviderKind>

/** Authentication mechanism for a connected provider account. */
const AccountAuthKind = z.enum(["oauth", "api_key"])
type AccountAuthKind = z.infer<typeof AccountAuthKind>

/** Configurable reasoning/thinking effort level. */
const ThinkingLevel = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ThinkingLevel = z.infer<typeof ThinkingLevel>

/** Public account summary returned to the UI (never exposes secrets or tokens). */
const AccountSummary = z.object({
	id: z.string(),
	provider: ProviderKind,
	auth_kind: AccountAuthKind,
	label: z.string(),
	email: z.string().optional(),
	external_account_id: z.string().optional(),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type AccountSummary = z.infer<typeof AccountSummary>

const DEFAULT_MODELS: Readonly<Record<ProviderKind, readonly string[]>> = {
	claude: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-6", "claude-sonnet-4-6"],
	codex: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6-luna"]
}

export { AccountAuthKind, AccountSummary, DEFAULT_MODELS, ProviderKind, ThinkingLevel }
