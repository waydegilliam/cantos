import { z } from "zod"

import { HarnessIdSchema, RunStateSchema, TurnUsageSchema } from "./harness.ts"
import { RequestPartSchema, ResponsePartSchema } from "./parts.ts"

const ThreadOriginSchema = z.enum(["user", "fork", "child_thread", "schedule"])
type ThreadOrigin = z.infer<typeof ThreadOriginSchema>

const DeliveryModeSchema = z.enum(["steer", "follow_up"])
type DeliveryMode = z.infer<typeof DeliveryModeSchema>

const TurnSourceSchema = z.object({
	kind: z.enum(["user", "linear", "github", "parent_thread", "schedule"]),
	actorUserId: z.string().optional(),
	externalActor: z.string().optional()
})
type TurnSource = z.infer<typeof TurnSourceSchema>

const TurnRequestSchema = z.object({
	kind: z.literal("request"),
	id: z.string(),
	seq: z.number().int().nonnegative(),
	parentItemId: z.string().optional(),
	deliveryMode: DeliveryModeSchema,
	source: TurnSourceSchema,
	parts: z.array(RequestPartSchema)
})
type TurnRequest = z.infer<typeof TurnRequestSchema>

const TurnResponseSchema = z.object({
	kind: z.literal("response"),
	id: z.string(),
	seq: z.number().int().nonnegative(),
	parentItemId: z.string().optional(),
	harnessId: HarnessIdSchema,
	accountId: z.string().optional(),
	modelId: z.string().optional(),
	nativeSessionId: z.string().optional(),
	state: RunStateSchema,
	parts: z.array(ResponsePartSchema),
	usage: TurnUsageSchema.optional(),
	providerDetails: z.record(z.string(), z.unknown()).optional()
})
type TurnResponse = z.infer<typeof TurnResponseSchema>

const ControlEntryEventSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("harness_switched"),
		from: HarnessIdSchema.optional(),
		to: HarnessIdSchema,
		accountId: z.string().optional()
	}),
	z.object({
		type: z.literal("branch_summary"),
		fromItemId: z.string(),
		summary: z.string()
	}),
	z.object({
		type: z.literal("external_link"),
		provider: z.enum(["linear", "github"]),
		ref: z.string(),
		url: z.string()
	})
])
type ControlEntryEvent = z.infer<typeof ControlEntryEventSchema>

const ControlEntrySchema = z.object({
	kind: z.literal("control"),
	id: z.string(),
	seq: z.number().int().nonnegative(),
	parentItemId: z.string().optional(),
	visibleToHandoff: z.boolean(),
	event: ControlEntryEventSchema
})
type ControlEntry = z.infer<typeof ControlEntrySchema>

/** Canonical append-only timeline entry persisted in thread_items. */
const ThreadItemSchema = z.discriminatedUnion("kind", [TurnRequestSchema, TurnResponseSchema, ControlEntrySchema])
type ThreadItem = z.infer<typeof ThreadItemSchema>

export {
	ControlEntryEventSchema,
	ControlEntrySchema,
	DeliveryModeSchema,
	ThreadItemSchema,
	ThreadOriginSchema,
	TurnRequestSchema,
	TurnResponseSchema,
	TurnSourceSchema
}
export type {
	ControlEntry,
	ControlEntryEvent,
	DeliveryMode,
	ThreadItem,
	ThreadOrigin,
	TurnRequest,
	TurnResponse,
	TurnSource
}
