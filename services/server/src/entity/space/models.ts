import { bigint, pgTable, text } from "drizzle-orm/pg-core"
import { z } from "zod"

import { ExecutionTierSchema, HarnessIdSchema, type ExecutionTier, type HarnessId } from "@cantos/core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { users } from "#/entity/user/models.ts"

/** Workspace container anchoring threads, default harness settings, and Space vaults. */
const spaces = pgTable("spaces", {
	...entityColumns(),
	organizationId: bigint("organization_id", { mode: "number" })
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	createdByUserId: bigint("created_by_user_id", { mode: "number" })
		.notNull()
		.references(() => users.id),
	name: text("name").notNull(),
	defaultTier: text("default_tier").$type<ExecutionTier>().notNull().default("virtual"),
	defaultHarness: text("default_harness").$type<HarnessId>().notNull().default("claude")
})

const SpaceCreateSchema = z.object({
	name: z.string().trim().min(1).max(120),
	defaultTier: ExecutionTierSchema.optional(),
	defaultHarness: HarnessIdSchema.optional()
})
type SpaceCreate = z.infer<typeof SpaceCreateSchema>

const SpacePublicSchema = z.object({
	publicId: z.uuid(),
	name: z.string(),
	defaultTier: ExecutionTierSchema,
	defaultHarness: HarnessIdSchema,
	createdAt: z.date(),
	updatedAt: z.date()
})
type SpacePublic = z.infer<typeof SpacePublicSchema>

export { SpaceCreateSchema, SpacePublicSchema, spaces }
export type { SpaceCreate, SpacePublic }
