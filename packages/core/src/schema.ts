import { z } from "zod"

/** Supported native coding harnesses wrapped by Cantos. */
const HarnessIdSchema = z.enum(["claude", "codex", "antigravity", "pi"])
type HarnessId = z.infer<typeof HarnessIdSchema>

/** Execution isolation tier: server-hosted virtual runtime or full container sandbox. */
const ExecutionTierSchema = z.enum(["virtual", "sandbox"])
type ExecutionTier = z.infer<typeof ExecutionTierSchema>

/** Lifecycle state of a thread or turn response. */
const RunStateSchema = z.enum(["queued", "incomplete", "suspended", "complete", "interrupted", "failed"])
type RunState = z.infer<typeof RunStateSchema>

const TerminalRunStateSchema = z.enum(["complete", "interrupted", "failed"])
type TerminalRunState = z.infer<typeof TerminalRunStateSchema>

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

const RequestPartSchema = z.discriminatedUnion("partKind", [
	z.object({
		partKind: z.literal("user-prompt"),
		text: z.string(),
		targetHarness: HarnessIdSchema.optional()
	}),
	z.object({
		partKind: z.literal("attachment"),
		mediaType: z.string(),
		uri: z.string(),
		name: z.string().optional()
	}),
	z.object({
		partKind: z.literal("handoff-context"),
		fromHarnesses: z.array(HarnessIdSchema),
		content: z.string()
	})
])
type RequestPart = z.infer<typeof RequestPartSchema>

const PromotedToolKindSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("shell"),
		command: z.string(),
		cwd: z.string().optional()
	}),
	z.object({
		kind: z.literal("file_edit"),
		path: z.string(),
		diff: z.string().optional()
	}),
	z.object({
		kind: z.literal("file_read"),
		path: z.string()
	}),
	z.object({
		kind: z.literal("search"),
		query: z.string()
	}),
	z.object({
		kind: z.literal("child_thread"),
		childThreadId: z.string().optional(),
		prompt: z.string().optional()
	}),
	z.object({
		kind: z.literal("other")
	})
])
type PromotedToolKind = z.infer<typeof PromotedToolKindSchema>

const ResponsePartSchema = z.discriminatedUnion("partKind", [
	z.object({
		partKind: z.literal("text"),
		partKey: z.string(),
		content: z.string()
	}),
	z.object({
		partKind: z.literal("thinking"),
		partKey: z.string(),
		content: z.string(),
		signature: z.string().optional(),
		harnessId: HarnessIdSchema
	}),
	z.object({
		partKind: z.literal("harness-tool-call"),
		partKey: z.string(),
		callId: z.string(),
		toolKind: PromotedToolKindSchema,
		rawName: z.string(),
		rawArgs: z.unknown()
	}),
	z.object({
		partKind: z.literal("harness-tool-return"),
		partKey: z.string(),
		callId: z.string(),
		content: z.unknown(),
		isError: z.boolean().optional(),
		durationMs: z.number().optional()
	})
])
type ResponsePart = z.infer<typeof ResponsePartSchema>

const TurnUsageSchema = z.object({
	inputTokens: z.number().int().nonnegative().optional(),
	outputTokens: z.number().int().nonnegative().optional(),
	cacheReadTokens: z.number().int().nonnegative().optional(),
	cacheWriteTokens: z.number().int().nonnegative().optional(),
	costUsd: z.number().nonnegative().optional()
})
type TurnUsage = z.infer<typeof TurnUsageSchema>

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
	ExecutionTierSchema,
	HarnessIdSchema,
	PromotedToolKindSchema,
	RequestPartSchema,
	ResponsePartSchema,
	RunStateSchema,
	TerminalRunStateSchema,
	ThreadItemSchema,
	ThreadOriginSchema,
	TurnRequestSchema,
	TurnResponseSchema,
	TurnSourceSchema,
	TurnUsageSchema
}
export type {
	ControlEntry,
	ControlEntryEvent,
	DeliveryMode,
	ExecutionTier,
	HarnessId,
	PromotedToolKind,
	RequestPart,
	ResponsePart,
	RunState,
	TerminalRunState,
	ThreadItem,
	ThreadOrigin,
	TurnRequest,
	TurnResponse,
	TurnSource,
	TurnUsage
}
