import { bigint, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core"
import { z } from "zod"

import {
	DeliveryModeSchema,
	ExecutionTierSchema,
	HarnessIdSchema,
	RunStateSchema,
	ThreadOriginSchema,
	type ExecutionTier,
	type HarnessId,
	type RunState,
	type ThreadOrigin
} from "@cantos/core"

import { entityColumns } from "#/database/mixins.ts"
import { organizations } from "#/entity/organization/models.ts"
import { spaces } from "#/entity/space/models.ts"
import { users } from "#/entity/user/models.ts"

/** Unified thread primitive backing interactive chats, forks, child threads, and scheduled runs. */
const threads = pgTable("threads", {
	...entityColumns(),
	organizationId: bigint("organization_id", { mode: "number" })
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	spaceId: bigint("space_id", { mode: "number" })
		.notNull()
		.references(() => spaces.id, { onDelete: "cascade" }),
	createdByUserId: bigint("created_by_user_id", { mode: "number" })
		.notNull()
		.references(() => users.id),
	parentThreadId: bigint("parent_thread_id", { mode: "number" }),
	forkedFromSeq: integer("forked_from_seq"),
	origin: text("origin").$type<ThreadOrigin>().notNull().default("user"),
	title: text("title").notNull().default("Untitled thread"),
	executionTier: text("execution_tier").$type<ExecutionTier>().notNull().default("virtual"),
	activeHarness: text("active_harness").$type<HarnessId>().notNull().default("claude"),
	nativeSessions: jsonb("native_sessions").$type<Partial<Record<HarnessId, string>>>().notNull().default({}),
	state: text("state").$type<RunState>().notNull().default("complete"),
	lastSeq: integer("last_seq").notNull().default(0)
})

const ThreadCreateSchema = z.object({
	spacePublicId: z.uuid(),
	title: z.string().trim().min(1).max(200).optional(),
	executionTier: ExecutionTierSchema.optional(),
	activeHarness: HarnessIdSchema.optional()
})
type ThreadCreate = z.infer<typeof ThreadCreateSchema>

const ThreadPostTurnSchema = z.object({
	text: z.string().trim().min(1),
	harnessId: HarnessIdSchema.optional(),
	modelId: z.string().optional(),
	deliveryMode: DeliveryModeSchema.default("follow_up")
})
type ThreadPostTurn = z.infer<typeof ThreadPostTurnSchema>

const ThreadPublicSchema = z.object({
	publicId: z.uuid(),
	spacePublicId: z.uuid(),
	origin: ThreadOriginSchema,
	title: z.string(),
	executionTier: ExecutionTierSchema,
	activeHarness: HarnessIdSchema,
	nativeSessions: z.record(z.string(), z.string()),
	state: RunStateSchema,
	lastSeq: z.number().int().nonnegative(),
	createdAt: z.date(),
	updatedAt: z.date()
})
type ThreadPublic = z.infer<typeof ThreadPublicSchema>

export { ThreadCreateSchema, ThreadPostTurnSchema, ThreadPublicSchema, threads }
export type { ThreadCreate, ThreadPostTurn, ThreadPublic }
