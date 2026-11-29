import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { users } from "#/entity/user/models.ts"

/** Interactive login session for desktop and web clients. */
const sessions = pgTable("sessions", {
	...entityColumns(),
	organizationId: bigint("organization_id", { mode: "number" })
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	userId: bigint("user_id", { mode: "number" })
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash").notNull().unique(),
	expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
})

export { sessions }
