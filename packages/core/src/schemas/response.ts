import { z } from "zod"

import { ConversationItem } from "./conversation-item.ts"
import { ModelId, ModelThinkingLevel } from "./model.ts"
import { Provider } from "./provider.ts"

const ResponseCreateRequest = z.object({
	conversation: z.string().min(1),
	input: z.union([z.string().min(1), z.array(ConversationItem).min(1)]),
	account_id: z.string().min(1),
	model: ModelId.optional(),
	thinking: ModelThinkingLevel.optional()
})
type ResponseCreateRequest = z.infer<typeof ResponseCreateRequest>

const ResponseTerminalStatus = z.enum(["completed", "cancelled", "failed"])
type ResponseTerminalStatus = z.infer<typeof ResponseTerminalStatus>

const ResponseUsage = z.object({
	input_tokens: z.number().int().nonnegative().optional(),
	output_tokens: z.number().int().nonnegative().optional(),
	cached_tokens: z.number().int().nonnegative().optional(),
	reasoning_tokens: z.number().int().nonnegative().optional()
})
type ResponseUsage = z.infer<typeof ResponseUsage>

const ResponseStreamEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("response.created"),
		response_id: z.string(),
		conversation_id: z.string(),
		provider: Provider,
		account_id: z.string(),
		model: z.string()
	}),
	z.object({
		type: z.literal("response.output_item.added"),
		item: ConversationItem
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
		item: ConversationItem
	}),
	z.object({
		type: z.literal("response.completed"),
		response_id: z.string(),
		status: ResponseTerminalStatus,
		usage: ResponseUsage.optional(),
		error: z.string().optional()
	})
])
type ResponseStreamEvent = z.infer<typeof ResponseStreamEvent>

export { ResponseCreateRequest, ResponseStreamEvent, ResponseTerminalStatus, ResponseUsage }
