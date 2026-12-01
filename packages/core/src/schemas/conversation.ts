import { z } from "zod"

import { ConversationItem } from "./conversation-item.ts"
import { ModelId } from "./model.ts"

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

const ConversationCreateRequest = Conversation.pick({
	default_account_id: true,
	default_model: true,
	metadata: true
})
	.partial()
	.extend({ title: z.string().max(200).optional() })
type ConversationCreateRequest = z.infer<typeof ConversationCreateRequest>

export { Conversation, ConversationCreateRequest, ConversationDetail }
