import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { users } from "#/entity/user/models.ts"

/** Revocable SHA-256-hashed Bearer API token scoped to an organization and user. */
const apiTokens = pgTable("api_tokens", {
	...entityColumns(),
	organizationId: bigint("organization_id", { mode: "number" })
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	userId: bigint("user_id", { mode: "number" })
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	tokenHash: text("token_hash").notNull().unique(),
	revokedAt: timestamp("revoked_at", { withTimezone: true })
})

export { apiTokens }
