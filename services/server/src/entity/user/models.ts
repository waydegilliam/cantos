import { pgTable, text } from "drizzle-orm/pg-core"
import { z } from "zod"

import { entityColumns } from "#/database/mixins.ts"

/** Human user account participating in one or more organizations. */
const users = pgTable("users", {
	...entityColumns(),
	email: text("email").notNull().unique(),
	displayName: text("display_name").notNull()
})

const UserPublicSchema = z.object({
	publicId: z.uuid(),
	email: z.email(),
	displayName: z.string(),
	createdAt: z.date()
})
type UserPublic = z.infer<typeof UserPublicSchema>

export { UserPublicSchema, users }
export type { UserPublic }
