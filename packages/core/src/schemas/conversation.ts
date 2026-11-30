import { z } from "zod"

import { ConversationItem } from "./conversation-items.ts"
import { ModelId, ModelThinkingLevel } from "./provider-models.ts"

const Conversation = z.object({
	id: z.string(),
	object: z.literal("conversation"),
	title: z.string(),
	default_account_id: z.string().optional(),
	default_model: ModelId.optional(),
	metadata: z.record(z.string(), z.string()),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type Conversation = z.infer<typeof Conversation>

const ConversationDetail = Conversation.extend({
	items: z.array(ConversationItem)
})
type ConversationDetail = z.infer<typeof ConversationDetail>

const CreateConversationRequest = Conversation.pick({
	default_account_id: true,
	default_model: true,
	metadata: true
})
	.partial()
	.extend({ title: z.string().max(200).optional() })
type CreateConversationRequest = z.infer<typeof CreateConversationRequest>

const CreateResponseRequest = z.object({
	conversation: z.string().min(1),
	input: z.union([z.string().min(1), z.array(ConversationItem).min(1)]),
	account_id: z.string().min(1),
	model: ModelId.optional(),
	thinking: ModelThinkingLevel.optional()
})
type CreateResponseRequest = z.infer<typeof CreateResponseRequest>

export { Conversation, ConversationDetail, CreateConversationRequest, CreateResponseRequest }
