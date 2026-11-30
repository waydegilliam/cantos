import { bigint, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core"

import type { ConversationItem, ProviderAuthType } from "@cantos/core"

interface StoredAccountCredentials {
	type: ProviderAuthType
	apiKey?: string
	baseUrl?: string
	accessToken?: string
	refreshToken?: string
	expiresAt?: number
}

const accountsTable = pgTable("accounts", {
	id: text("id").primaryKey(),
	provider: text("provider").notNull(),
	authType: text("auth_type").notNull(),
	label: text("label").notNull(),
	email: text("email"),
	providerAccountId: text("provider_account_id"),
	credentials: jsonb("credentials").$type<StoredAccountCredentials>().notNull(),
	createdAt: bigint("created_at", { mode: "number" }).notNull(),
	updatedAt: bigint("updated_at", { mode: "number" }).notNull()
})

const conversationsTable = pgTable("conversations", {
	id: text("id").primaryKey(),
	title: text("title").notNull(),
	defaultAccountId: text("default_account_id").references(() => accountsTable.id, { onDelete: "set null" }),
	defaultModel: text("default_model"),
	metadata: jsonb("metadata").$type<Record<string, string>>().notNull(),
	createdAt: bigint("created_at", { mode: "number" }).notNull(),
	updatedAt: bigint("updated_at", { mode: "number" }).notNull()
})

const conversationItemsTable = pgTable(
	"conversation_items",
	{
		id: text("id").primaryKey(),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => conversationsTable.id, { onDelete: "cascade" }),
		seq: integer("seq").notNull(),
		type: text("type").notNull(),
		provider: text("provider"),
		accountId: text("account_id"),
		model: text("model"),
		payload: jsonb("payload").$type<ConversationItem>().notNull(),
		createdAt: bigint("created_at", { mode: "number" }).notNull()
	},
	(table) => [uniqueIndex("conversation_items_conv_seq_idx").on(table.conversationId, table.seq)]
)

const databaseSchema = {
	accounts: accountsTable,
	conversations: conversationsTable,
	conversationItems: conversationItemsTable
}

export { accountsTable, conversationItemsTable, conversationsTable, databaseSchema }
export type { StoredAccountCredentials }
