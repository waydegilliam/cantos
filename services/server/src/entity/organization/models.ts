import { pgTable, text } from "drizzle-orm/pg-core"
import { z } from "zod"

import { entityColumns } from "#/database/mixins.ts"

/** Top-level tenant boundary owning spaces, threads, memberships, and credentials. */
const organizations = pgTable("organizations", {
	...entityColumns(),
	slug: text("slug").notNull().unique(),
	name: text("name").notNull()
})

const OrganizationCreateSchema = z.object({
	slug: z.string().trim().min(1).max(80),
	name: z.string().trim().min(1).max(120)
})
type OrganizationCreate = z.infer<typeof OrganizationCreateSchema>

const OrganizationPublicSchema = z.object({
	publicId: z.uuid(),
	slug: z.string(),
	name: z.string(),
	createdAt: z.date()
})
type OrganizationPublic = z.infer<typeof OrganizationPublicSchema>

export { OrganizationCreateSchema, OrganizationPublicSchema, organizations }
export type { OrganizationCreate, OrganizationPublic }
