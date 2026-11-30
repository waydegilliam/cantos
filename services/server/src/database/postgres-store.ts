import type { CantosDatabase } from "#/database/engine.ts"
import { accountsTable, conversationItemsTable, conversationsTable } from "#/database/schema.ts"
import {
	type AccountRecord,
	type CantosStore,
	type CreateAccountInput,
	type CreateConversationInput,
	toAccountSummary,
	type UpdateAccountTokensInput,
	type UpdateConversationInput
} from "#/database/store.ts"
import { asc, desc, eq, sql } from "drizzle-orm"
import { randomUUID } from "node:crypto"

import type {
	AccountAuthKind,
	AccountSummary,
	Conversation,
	ConversationDetail,
	ConversationItem,
	ModelId,
	ProviderKind
} from "@cantos/core"

function mapAccountRow(row: typeof accountsTable.$inferSelect): AccountRecord {
	return {
		id: row.id,
		provider: row.provider as ProviderKind,
		authKind: row.authKind as AccountAuthKind,
		label: row.label,
		email: row.email ?? undefined,
		externalAccountId: row.externalAccountId ?? undefined,
		credentials: row.credentials,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	}
}

function mapConversationRow(row: typeof conversationsTable.$inferSelect): Conversation {
	return {
		id: row.id,
		object: "conversation",
		title: row.title,
		default_account_id: row.defaultAccountId ?? undefined,
		default_model: (row.defaultModel as ModelId | null) ?? undefined,
		metadata: row.metadata,
		created_at: row.createdAt,
		updated_at: row.updatedAt
	}
}

/** Postgres + Drizzle implementation of CantosStore. */
class PostgresStore implements CantosStore {
	readonly #db: CantosDatabase

	constructor(db: CantosDatabase) {
		this.#db = db
	}

	async listAccounts(): Promise<AccountSummary[]> {
		const rows = await this.#db.select().from(accountsTable).orderBy(asc(accountsTable.createdAt))
		return rows.map((row) => toAccountSummary(mapAccountRow(row)))
	}

	async getAccount(id: string): Promise<AccountRecord | undefined> {
		const [first] = await this.#db.select().from(accountsTable).where(eq(accountsTable.id, id)).limit(1)
		return first === undefined ? undefined : mapAccountRow(first)
	}

	async createAccount(input: CreateAccountInput): Promise<AccountSummary> {
		const now = Date.now()
		const id = `acct_${randomUUID()}`
		const [row] = await this.#db
			.insert(accountsTable)
			.values({
				id,
				provider: input.provider,
				authKind: input.authKind,
				label: input.label,
				email: input.email,
				externalAccountId: input.externalAccountId,
				credentials: input.credentials,
				createdAt: now,
				updatedAt: now
			})
			.returning()
		if (row === undefined) {
			throw new Error("Failed to insert account")
		}
		return toAccountSummary(mapAccountRow(row))
	}

	async updateAccountTokens(id: string, tokens: UpdateAccountTokensInput): Promise<void> {
		const existing = await this.getAccount(id)
		if (existing === undefined) {
			return
		}
		await this.#db
			.update(accountsTable)
			.set({
				externalAccountId: tokens.externalAccountId ?? existing.externalAccountId,
				credentials: {
					...existing.credentials,
					kind: "oauth",
					accessToken: tokens.accessToken,
					refreshToken: tokens.refreshToken ?? existing.credentials.refreshToken,
					expiresAt: tokens.expiresAt ?? existing.credentials.expiresAt
				},
				updatedAt: Date.now()
			})
			.where(eq(accountsTable.id, id))
	}

	async deleteAccount(id: string): Promise<boolean> {
		const deleted = await this.#db
			.delete(accountsTable)
			.where(eq(accountsTable.id, id))
			.returning({ id: accountsTable.id })
		return deleted.length > 0
	}

	async listConversations(): Promise<Conversation[]> {
		const rows = await this.#db.select().from(conversationsTable).orderBy(desc(conversationsTable.updatedAt))
		return rows.map((row) => mapConversationRow(row))
	}

	async getConversation(id: string): Promise<ConversationDetail | undefined> {
		const [conv] = await this.#db.select().from(conversationsTable).where(eq(conversationsTable.id, id)).limit(1)
		if (conv === undefined) {
			return undefined
		}
		const itemRows = await this.#db
			.select()
			.from(conversationItemsTable)
			.where(eq(conversationItemsTable.conversationId, id))
			.orderBy(asc(conversationItemsTable.seq))
		return {
			...mapConversationRow(conv),
			items: itemRows.map((row) => row.payload)
		}
	}

	async createConversation(input: CreateConversationInput): Promise<Conversation> {
		const now = Date.now()
		const id = `conv_${randomUUID()}`
		const [row] = await this.#db
			.insert(conversationsTable)
			.values({
				id,
				title: input.title ?? "New Chat",
				defaultAccountId: input.defaultAccountId,
				defaultModel: input.defaultModel,
				metadata: input.metadata ?? {},
				createdAt: now,
				updatedAt: now
			})
			.returning()
		if (row === undefined) {
			throw new Error("Failed to insert conversation")
		}
		return mapConversationRow(row)
	}

	async updateConversation(id: string, input: UpdateConversationInput): Promise<Conversation | undefined> {
		const [row] = await this.#db
			.update(conversationsTable)
			.set({
				...(input.title === undefined ? {} : { title: input.title }),
				...(input.defaultAccountId === undefined ? {} : { defaultAccountId: input.defaultAccountId }),
				...(input.defaultModel === undefined ? {} : { defaultModel: input.defaultModel }),
				updatedAt: Date.now()
			})
			.where(eq(conversationsTable.id, id))
			.returning()
		return row === undefined ? undefined : mapConversationRow(row)
	}

	async deleteConversation(id: string): Promise<boolean> {
		const deleted = await this.#db
			.delete(conversationsTable)
			.where(eq(conversationsTable.id, id))
			.returning({ id: conversationsTable.id })
		return deleted.length > 0
	}

	async appendItems(conversationId: string, items: readonly ConversationItem[]): Promise<ConversationItem[]> {
		if (items.length === 0) {
			return []
		}
		const maxRows = await this.#db
			.select({ maxSeq: sql<number>`coalesce(max(${conversationItemsTable.seq}), -1)` })
			.from(conversationItemsTable)
			.where(eq(conversationItemsTable.conversationId, conversationId))
		let nextSeq = (maxRows[0]?.maxSeq ?? -1) + 1

		const values = items.map((item) => {
			const seq = nextSeq
			nextSeq += 1
			return {
				id: item.id,
				conversationId,
				seq,
				type: item.type,
				provider: "provider" in item ? item.provider : undefined,
				accountId: "account_id" in item ? item.account_id : undefined,
				model: "model" in item ? item.model : undefined,
				payload: item,
				createdAt: item.created_at
			}
		})

		await this.#db.insert(conversationItemsTable).values(values)
		await this.#db
			.update(conversationsTable)
			.set({ updatedAt: Date.now() })
			.where(eq(conversationsTable.id, conversationId))

		return [...items]
	}
}

export { PostgresStore }
