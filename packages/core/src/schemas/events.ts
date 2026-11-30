import { z } from "zod"

import { ConversationItemSchema } from "./items.ts"
import { ProviderKindSchema } from "./provider.ts"

const ResponseTerminalStatusSchema = z.enum(["completed", "cancelled", "failed"])
type ResponseTerminalStatus = z.infer<typeof ResponseTerminalStatusSchema>

/** Token usage accounting for a single response turn. */
const ResponseUsageSchema = z.object({
	input_tokens: z.number().int().nonnegative().optional(),
	output_tokens: z.number().int().nonnegative().optional(),
	cached_tokens: z.number().int().nonnegative().optional(),
	reasoning_tokens: z.number().int().nonnegative().optional()
})
type ResponseUsage = z.infer<typeof ResponseUsageSchema>

const ResponseStreamEventSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("response.created"),
		response_id: z.string(),
		conversation_id: z.string(),
		provider: ProviderKindSchema,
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

export { ResponseStreamEventSchema, ResponseTerminalStatusSchema, ResponseUsageSchema }
export type { ResponseStreamEvent, ResponseTerminalStatus, ResponseUsage }
