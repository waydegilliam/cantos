import { z } from "zod"

import { ConversationItemSchema } from "./items.ts"
import { ProviderIdSchema, ResponseUsageSchema } from "./provider.ts"

const ResponseTerminalStatusSchema = z.enum(["completed", "cancelled", "failed"])
type ResponseTerminalStatus = z.infer<typeof ResponseTerminalStatusSchema>

/** Streaming SSE events emitted by POST /v1/responses and HarnessAdapter.streamResponse. */
const ResponseStreamEventSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("response.created"),
		response_id: z.string(),
		conversation_id: z.string(),
		provider: ProviderIdSchema,
		account_id: z.string(),
		model: z.string()
	}),
	z.object({
		type: z.literal("response.output_item.added"),
		item: ConversationItemSchema
	}),
	z.object({
		type: z.literal("response.output_text.delta"),
		item_id: z.string(),
		delta: z.string()
	}),
	z.object({
		type: z.literal("response.reasoning_summary_text.delta"),
		item_id: z.string(),
		delta: z.string()
	}),
	z.object({
		type: z.literal("response.output_item.done"),
		item: ConversationItemSchema
	}),
	z.object({
		type: z.literal("response.completed"),
		response_id: z.string(),
		status: ResponseTerminalStatusSchema,
		usage: ResponseUsageSchema.optional(),
		error: z.string().optional()
	})
])
type ResponseStreamEvent = z.infer<typeof ResponseStreamEventSchema>

export { ResponseStreamEventSchema, ResponseTerminalStatusSchema }
export type { ResponseStreamEvent, ResponseTerminalStatus }
