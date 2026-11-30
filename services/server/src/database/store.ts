import type { StoredAccountCredentials } from "#/database/schema.ts"

import type {
	Conversation,
	ConversationDetail,
	ConversationItem,
	ModelId,
	Provider,
	ProviderAccount,
	ProviderAuthType
} from "@cantos/core"

/** Full account record including credentials (server-internal only). */
interface AccountRecord {
	id: string
	provider: Provider
	authType: ProviderAuthType
	label: string
	email?: string
	providerAccountId?: string
	credentials: StoredAccountCredentials
	createdAt: number
	updatedAt: number
}

interface CreateAccountInput {
	provider: Provider
	authType: ProviderAuthType
	label: string
	email?: string
	providerAccountId?: string
	credentials: StoredAccountCredentials
}

interface UpdateAccountTokensInput {
	accessToken: string
	refreshToken?: string
	expiresAt?: number
	providerAccountId?: string
}

interface CreateConversationInput {
	title?: string
	defaultAccountId?: string
	defaultModel?: ModelId
	metadata?: Record<string, string>
}

interface UpdateConversationInput {
	title?: string
	defaultAccountId?: string
	defaultModel?: ModelId
}

/** Persistence contract for singleplayer accounts, conversations, and flat Responses-API items. */
interface CantosStore {
	listAccounts: () => Promise<ProviderAccount[]>
	getAccount: (id: string) => Promise<AccountRecord | undefined>
	createAccount: (input: CreateAccountInput) => Promise<ProviderAccount>
	updateAccountTokens: (id: string, tokens: UpdateAccountTokensInput) => Promise<void>
	deleteAccount: (id: string) => Promise<boolean>

	listConversations: () => Promise<Conversation[]>
	getConversation: (id: string) => Promise<ConversationDetail | undefined>
	createConversation: (input: CreateConversationInput) => Promise<Conversation>
	updateConversation: (id: string, input: UpdateConversationInput) => Promise<Conversation | undefined>
	deleteConversation: (id: string) => Promise<boolean>
	appendItems: (conversationId: string, items: readonly ConversationItem[]) => Promise<ConversationItem[]>
}

function toProviderAccount(record: AccountRecord): ProviderAccount {
	return {
		id: record.id,
		provider: record.provider,
		provider_account_id: record.providerAccountId,
		auth_type: record.authType,
		label: record.label,
		email: record.email,
		created_at: record.createdAt,
		updated_at: record.updatedAt
	}
}

export { toProviderAccount }
export type {
	AccountRecord,
	CantosStore,
	CreateAccountInput,
	CreateConversationInput,
	UpdateAccountTokensInput,
	UpdateConversationInput
}
