import { bigint, boolean, timestamp, uuid } from "drizzle-orm/pg-core"

/** Adds timezone-aware created_at and updated_at columns. */
function timestampColumns() {
	return {
		createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
	}
}

/** Adds a soft-delete boolean column defaulting to false. */
function deleteColumns() {
	return {
		deleted: boolean("deleted").notNull().default(false)
	}
}

/** Standard entity columns: bigint identity PK, external UUID public_id, timestamps, and soft-delete flag. */
function entityColumns() {
	return {
		id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		publicId: uuid("public_id").notNull().unique().defaultRandom(),
		...timestampColumns(),
		...deleteColumns()
	}
}

export { deleteColumns, entityColumns, timestampColumns }
