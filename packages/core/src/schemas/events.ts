import { z } from "zod"

import { HarnessIdSchema, TerminalRunStateSchema, TurnUsageSchema } from "./harness.ts"
import { ResponsePartSchema } from "./parts.ts"
import { ThreadItemSchema, TurnRequestSchema } from "./thread-items.ts"

const PartDeltaSchema = z.discriminatedUnion("deltaKind", [
	z.object({ deltaKind: z.literal("text"), text: z.string() }),
	z.object({ deltaKind: z.literal("thinking"), text: z.string() })
])
type PartDelta = z.infer<typeof PartDeltaSchema>

const PendingWorkSchema = z.object({
	backgroundTasks: z.number().int().nonnegative(),
	scheduledWakeups: z.number().int().nonnegative()
})

/** Canonical streaming events emitted by harness adapters over the live event bus. */
const TurnStreamEventSchema = z.discriminatedUnion("eventKind", [
	z.object({
		eventKind: z.literal("part_start"),
		turnId: z.string(),
		seq: z.number().int().nonnegative(),
		index: z.number().int().nonnegative(),
		part: ResponsePartSchema
	}),
	z.object({
		eventKind: z.literal("part_delta"),
		turnId: z.string(),
		seq: z.number().int().nonnegative(),
		index: z.number().int().nonnegative(),
		delta: PartDeltaSchema
	}),
	z.object({
		eventKind: z.literal("tool_progress"),
		turnId: z.string(),
		callId: z.string(),
		chunk: z.string()
	}),
	z.object({
		eventKind: z.literal("part_end"),
		turnId: z.string(),
		seq: z.number().int().nonnegative(),
		index: z.number().int().nonnegative(),
		part: ResponsePartSchema
	}),
	z.object({
		eventKind: z.literal("session_bound"),
		turnId: z.string(),
		harnessId: HarnessIdSchema,
		nativeSessionId: z.string(),
		modelId: z.string().optional()
	}),
	z.object({
		eventKind: z.literal("turn_finished"),
		turnId: z.string(),
		seq: z.number().int().nonnegative(),
		state: TerminalRunStateSchema,
		pendingWork: PendingWorkSchema.optional(),
		usage: TurnUsageSchema.optional(),
		errorMessage: z.string().optional()
	})
])
type TurnStreamEvent = z.infer<typeof TurnStreamEventSchema>

/** Control signals published to interrupt or steer an in-flight turn. */
const ControlSignalSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("interrupt"), reason: z.string().optional() }),
	z.object({ type: z.literal("steer"), request: TurnRequestSchema })
])
type ControlSignal = z.infer<typeof ControlSignalSchema>

/** WebSocket frame sent from cantos-server during cursor replay and live streaming. */
const ServerWsFrameSchema = z.discriminatedUnion("frameKind", [
	z.object({ frameKind: z.literal("item"), item: ThreadItemSchema }),
	z.object({ frameKind: z.literal("stream_event"), streamId: z.string().optional(), event: TurnStreamEventSchema }),
	z.object({ frameKind: z.literal("replay_complete"), lastSeq: z.number().int().nonnegative() })
])
type ServerWsFrame = z.infer<typeof ServerWsFrameSchema>

export { ControlSignalSchema, PartDeltaSchema, ServerWsFrameSchema, TurnStreamEventSchema }
export type { ControlSignal, PartDelta, ServerWsFrame, TurnStreamEvent }
