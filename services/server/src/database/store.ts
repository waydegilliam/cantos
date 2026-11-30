import type { StoredAccountCredentials } from "#/database/schema.ts"

import type {
	AccountAuthKind,
	AccountSummary,
	Conversation,
	ConversationDetail,
	ConversationItem,
	ModelId,
	ProviderKind
} from "@cantos/core"

/** Full account record including credentials (server-internal only). */
interface AccountRecord {
	id: string
	provider: ProviderKind
	authKind: AccountAuthKind
	label: string
	email?: string
	externalAccountId?: string
	credentials: StoredAccountCredentials
	createdAt: number
	updatedAt: number
}

interface CreateAccountInput {
	provider: ProviderKind
	authKind: AccountAuthKind
	label: string
	email?: string
	externalAccountId?: string
	credentials: StoredAccountCredentials
}

interface UpdateAccountTokensInput {
	accessToken: string
	refreshToken?: string
	expiresAt?: number
	externalAccountId?: string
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
	listAccounts: () => Promise<AccountSummary[]>
	getAccount: (id: string) => Promise<AccountRecord | undefined>
	createAccount: (input: CreateAccountInput) => Promise<AccountSummary>
	updateAccountTokens: (id: string, tokens: UpdateAccountTokensInput) => Promise<void>
	deleteAccount: (id: string) => Promise<boolean>

	listConversations: () => Promise<Conversation[]>
	getConversation: (id: string) => Promise<ConversationDetail | undefined>
	createConversation: (input: CreateConversationInput) => Promise<Conversation>
	updateConversation: (id: string, input: UpdateConversationInput) => Promise<Conversation | undefined>
	deleteConversation: (id: string) => Promise<boolean>
	appendItems: (conversationId: string, items: readonly ConversationItem[]) => Promise<ConversationItem[]>
}

function toAccountSummary(record: AccountRecord): AccountSummary {
	return {
		id: record.id,
		provider: record.provider,
		auth_kind: record.authKind,
		label: record.label,
		email: record.email,
		external_account_id: record.externalAccountId,
		created_at: record.createdAt,
		updated_at: record.updatedAt
	}
}

export { toAccountSummary }
export type {
	AccountRecord,
	CantosStore,
	CreateAccountInput,
	CreateConversationInput,
	UpdateAccountTokensInput,
	UpdateConversationInput
}
