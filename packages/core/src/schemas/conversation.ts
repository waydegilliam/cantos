import { z } from "zod"

import { ConversationItemSchema } from "./items.ts"
import { ThinkingLevelSchema } from "./provider.ts"

/** Persistent conversation container (OpenAI Responses API shape). */
const ConversationSchema = z.object({
	id: z.string(),
	object: z.literal("conversation"),
	title: z.string(),
	default_account_id: z.string().optional(),
	default_model: z.string().optional(),
	metadata: z.record(z.string(), z.string()),
	created_at: z.number().int(),
	updated_at: z.number().int()
})
type Conversation = z.infer<typeof ConversationSchema>

const ConversationDetailSchema = ConversationSchema.extend({
	items: z.array(ConversationItemSchema)
})
type ConversationDetail = z.infer<typeof ConversationDetailSchema>

const CreateConversationRequestSchema = z.object({
	title: z.string().max(200).optional(),
	default_account_id: z.string().optional(),
	default_model: z.string().optional(),
	metadata: z.record(z.string(), z.string()).optional()
})
type CreateConversationRequest = z.infer<typeof CreateConversationRequestSchema>

const CreateResponseRequestSchema = z.object({
	conversation: z.string().min(1),
	input: z.union([z.string().min(1), z.array(ConversationItemSchema).min(1)]),
	account_id: z.string().min(1),
	model: z.string().optional(),
	thinking: ThinkingLevelSchema.optional()
})
type CreateResponseRequest = z.infer<typeof CreateResponseRequestSchema>

export { ConversationDetailSchema, ConversationSchema, CreateConversationRequestSchema, CreateResponseRequestSchema }
export type { Conversation, ConversationDetail, CreateConversationRequest, CreateResponseRequest }
