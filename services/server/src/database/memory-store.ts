import {
	type AccountRecord,
	type CantosStore,
	type CreateAccountInput,
	type CreateConversationInput,
	toProviderAccount,
	type UpdateAccountTokensInput,
	type UpdateConversationInput
} from "#/database/store.ts"
import { randomUUID } from "node:crypto"

import type { Conversation, ConversationDetail, ConversationItem, ProviderAccount } from "@cantos/core"

/** In-memory CantosStore implementation for fast unit and route tests. */
class MemoryStore implements CantosStore {
	readonly #accounts = new Map<string, AccountRecord>()
	readonly #conversations = new Map<string, Conversation>()
	readonly #items = new Map<string, ConversationItem[]>()

	listAccounts(): Promise<ProviderAccount[]> {
		const list = [...this.#accounts.values()]
			.toSorted((left, right) => left.createdAt - right.createdAt)
			.map((rec) => toProviderAccount(rec))
		return Promise.resolve(list)
	}

	getAccount(id: string): Promise<AccountRecord | undefined> {
		const found = this.#accounts.get(id)
		return Promise.resolve(found === undefined ? undefined : structuredClone(found))
	}

	createAccount(input: CreateAccountInput): Promise<ProviderAccount> {
		const now = Date.now()
		const record: AccountRecord = {
			id: `acct_${randomUUID()}`,
			provider: input.provider,
			authType: input.authType,
			label: input.label,
			email: input.email,
			providerAccountId: input.providerAccountId,
			credentials: structuredClone(input.credentials),
			createdAt: now,
			updatedAt: now
		}
		this.#accounts.set(record.id, record)
		return Promise.resolve(toProviderAccount(record))
	}

	updateAccountTokens(id: string, tokens: UpdateAccountTokensInput): Promise<void> {
		const existing = this.#accounts.get(id)
		if (existing !== undefined) {
			existing.providerAccountId = tokens.providerAccountId ?? existing.providerAccountId
			existing.credentials = {
				...existing.credentials,
				kind: "oauth",
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken ?? existing.credentials.refreshToken,
				expiresAt: tokens.expiresAt ?? existing.credentials.expiresAt
			}
			existing.updatedAt = Date.now()
		}
		return Promise.resolve()
	}

	deleteAccount(id: string): Promise<boolean> {
		return Promise.resolve(this.#accounts.delete(id))
	}

	listConversations(): Promise<Conversation[]> {
		const list = [...this.#conversations.values()].toSorted((left, right) => right.updated_at - left.updated_at)
		return Promise.resolve(list.map((conv) => structuredClone(conv)))
	}

	getConversation(id: string): Promise<ConversationDetail | undefined> {
		const conv = this.#conversations.get(id)
		if (conv === undefined) {
			return Promise.resolve(undefined)
		}
		const items = this.#items.get(id) ?? []
		return Promise.resolve({ ...structuredClone(conv), items: structuredClone(items) })
	}

	createConversation(input: CreateConversationInput): Promise<Conversation> {
		const now = Date.now()
		const conv: Conversation = {
			id: `conv_${randomUUID()}`,
			object: "conversation",
			title: input.title ?? "New Chat",
			default_account_id: input.defaultAccountId,
			default_model: input.defaultModel,
			metadata: input.metadata ?? {},
			created_at: now,
			updated_at: now
		}
		this.#conversations.set(conv.id, conv)
		this.#items.set(conv.id, [])
		return Promise.resolve(structuredClone(conv))
	}

	updateConversation(id: string, input: UpdateConversationInput): Promise<Conversation | undefined> {
		const conv = this.#conversations.get(id)
		if (conv === undefined) {
			return Promise.resolve(undefined)
		}
		if (input.title !== undefined) {
			conv.title = input.title
		}
		if (input.defaultAccountId !== undefined) {
			conv.default_account_id = input.defaultAccountId
		}
		if (input.defaultModel !== undefined) {
			conv.default_model = input.defaultModel
		}
		conv.updated_at = Date.now()
		return Promise.resolve(structuredClone(conv))
	}

	deleteConversation(id: string): Promise<boolean> {
		this.#items.delete(id)
		return Promise.resolve(this.#conversations.delete(id))
	}

	appendItems(conversationId: string, items: readonly ConversationItem[]): Promise<ConversationItem[]> {
		const list = this.#items.get(conversationId)
		if (list === undefined) {
			return Promise.reject(new Error(`Conversation not found: ${conversationId}`))
		}
		for (const item of items) {
			list.push(structuredClone(item))
		}
		const conv = this.#conversations.get(conversationId)
		if (conv !== undefined) {
			conv.updated_at = Date.now()
		}
		return Promise.resolve([...items])
	}
}

export { MemoryStore }
