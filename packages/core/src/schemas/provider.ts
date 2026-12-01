import { z } from "zod"

const Provider = z.enum(["claude", "codex"])
type Provider = z.infer<typeof Provider>

const ProviderAuthType = z.enum(["oauth", "api_key"])
type ProviderAuthType = z.infer<typeof ProviderAuthType>

const ProviderAccount = z.object({
	id: z.string(),
	type: Provider,
	account_id: z.string().optional(),
	auth_type: ProviderAuthType,
	label: z.string(),
	email: z.string().optional(),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type ProviderAccount = z.infer<typeof ProviderAccount>

export { Provider, ProviderAccount, ProviderAuthType }
