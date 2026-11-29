import { bigint, integer, pgTable, text } from "drizzle-orm/pg-core"

import type { HarnessId } from "@cantos/core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { users } from "#/entity/user/models.ts"

/** Envelope-encrypted harness credential bundle with optimistic-locking version and quota state. */
const accountProfiles = pgTable("account_profiles", {
	...entityColumns(),
	organizationId: bigint("organization_id", { mode: "number" })
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	ownerUserId: bigint("owner_user_id", { mode: "number" })
		.notNull()
		.references(() => users.id),
	scope: text("scope").$type<"personal" | "org">().notNull().default("personal"),
	harnessId: text("harness_id").$type<HarnessId>().notNull(),
	label: text("label").notNull(),
	encryptedBundle: text("encrypted_bundle").notNull(),
	version: integer("version").notNull().default(1),
	state: text("state")
		.$type<"available" | "rate_limited" | "extra_usage_active" | "auth_expired">()
		.notNull()
		.default("available")
})

export { accountProfiles }
