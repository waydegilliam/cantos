import { bigint, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core"
import { z } from "zod"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { users } from "#/entity/user/models.ts"

const OrganizationRoleSchema = z.enum(["owner", "admin", "member"])
type OrganizationRole = z.infer<typeof OrganizationRoleSchema>

/** Join table assigning a user's authorization role within an organization. */
const organizationMemberships = pgTable(
	"organization_memberships",
	{
		...entityColumns(),
		organizationId: bigint("organization_id", { mode: "number" })
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		role: text("role").$type<OrganizationRole>().notNull()
	},
	(table) => [
		uniqueIndex("uq_organization_memberships_organization_id_user_id").on(table.organizationId, table.userId)
	]
)

export { organizationMemberships, OrganizationRoleSchema }
export type { OrganizationRole }
