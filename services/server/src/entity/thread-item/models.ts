import { bigint, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core"

import type { ThreadItem } from "@cantos/core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { threads } from "#/entity/thread/models.ts"

/** Append-only canonical ThreadItem timeline ordered by per-thread seq for replay and handoffs. */
const threadItems = pgTable(
	"thread_items",
	{
		...entityColumns(),
		organizationId: bigint("organization_id", { mode: "number" })
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		threadId: bigint("thread_id", { mode: "number" })
			.notNull()
			.references(() => threads.id, { onDelete: "cascade" }),
		itemId: text("item_id").notNull().unique(),
		seq: integer("seq").notNull(),
		kind: text("kind").$type<ThreadItem["kind"]>().notNull(),
		payload: jsonb("payload").$type<ThreadItem>().notNull()
	},
	(table) => [uniqueIndex("uq_thread_items_thread_id_seq").on(table.threadId, table.seq)]
)

export { threadItems }
