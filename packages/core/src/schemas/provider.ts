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

export { Provider, ProviderAccount, ProviderAuthType }
