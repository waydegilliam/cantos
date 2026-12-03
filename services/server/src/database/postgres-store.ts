import type { CantosDatabase } from "#/database/engine.ts"
import { accountsTable, conversationItemsTable, conversationsTable } from "#/database/schema.ts"
import {
	type AccountRecord,
	type CantosStore,
	type CreateAccountInput,
	type CreateConversationInput,
	toProviderAccount,
	type UpdateAccountTokensInput,
	type UpdateConversationInput
} from "#/database/store.ts"
import { asc, desc, eq, sql } from "drizzle-orm"
import { randomUUID } from "node:crypto"

import {
	type Conversation,
	type ConversationDetail,
	type ConversationItem,
	ModelId,
	Provider,
	type ProviderAccount,
	ProviderAuthType
} from "@cantos/core"

function mapAccountRow(row: typeof accountsTable.$inferSelect): AccountRecord {
	return {
		id: row.id,
		provider: Provider.parse(row.provider),
		authType: ProviderAuthType.parse(row.authType),
		label: row.label,
		email: row.email ?? undefined,
		providerAccountId: row.providerAccountId ?? undefined,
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
		default_model: row.defaultModel === null ? undefined : ModelId.parse(row.defaultModel),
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

	async listAccounts(): Promise<ProviderAccount[]> {
		const rows = await this.#db.select().from(accountsTable).orderBy(asc(accountsTable.createdAt))
		return rows.map((row) => toProviderAccount(mapAccountRow(row)))
	}

	async getAccount(id: string): Promise<AccountRecord | undefined> {
		const [first] = await this.#db.select().from(accountsTable).where(eq(accountsTable.id, id)).limit(1)
		return first === undefined ? undefined : mapAccountRow(first)
	}

	async createAccount(input: CreateAccountInput): Promise<ProviderAccount> {
		const now = Date.now()
		const id = `acct_${randomUUID()}`
		const [row] = await this.#db
			.insert(accountsTable)
			.values({
				id,
				provider: input.provider,
				authType: input.authType,
				label: input.label,
				email: input.email,
				providerAccountId: input.providerAccountId,
				credentials: input.credentials,
				createdAt: now,
				updatedAt: now
			})
			.returning()
		if (row === undefined) {
			throw new Error("Failed to insert account")
		}
		return toProviderAccount(mapAccountRow(row))
	}

	async updateAccountTokens(id: string, tokens: UpdateAccountTokensInput): Promise<void> {
		const existing = await this.getAccount(id)
		if (existing === undefined) {
			return
		}
		await this.#db
			.update(accountsTable)
			.set({
				providerAccountId: tokens.providerAccountId ?? existing.providerAccountId,
				credentials: {
					...existing.credentials,
					type: "oauth",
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
			const provider = "provider" in item ? item.provider : undefined
			return {
				id: item.id,
				conversationId,
				seq,
				type: item.type,
				provider: provider?.type,
				accountId: provider?.account_id,
				model: provider?.model,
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
