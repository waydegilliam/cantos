import { z } from "zod"

import { ProviderKindSchema } from "./provider.ts"

const MessageContentPartSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input_text"), text: z.string() }),
	z.object({ type: z.literal("output_text"), text: z.string() })
])
type MessageContentPart = z.infer<typeof MessageContentPartSchema>

const ItemAttributionFields = {
	provider: ProviderKindSchema.optional(),
	account_id: z.string().optional(),
	model: z.string().optional(),
	created_at: z.number().int()
}

const MessageItemSchema = z.object({
	id: z.string(),
	type: z.literal("message"),
	role: z.enum(["user", "assistant", "system", "developer"]),
	content: z.array(MessageContentPartSchema),
	...ItemAttributionFields
})
type MessageItem = z.infer<typeof MessageItemSchema>

const ReasoningItemSchema = z.object({
	id: z.string(),
	type: z.literal("reasoning"),
	summary: z.string(),
	signature: z.string().optional(),
	...ItemAttributionFields
})
type ReasoningItem = z.infer<typeof ReasoningItemSchema>

const FunctionCallItemSchema = z.object({
	id: z.string(),
	type: z.literal("function_call"),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string(),
	is_custom: z.boolean().optional(),
	...ItemAttributionFields
})
type FunctionCallItem = z.infer<typeof FunctionCallItemSchema>

const FunctionCallOutputItemSchema = z.object({
	id: z.string(),
	type: z.literal("function_call_output"),
	call_id: z.string(),
	output: z.string(),
	is_error: z.boolean().optional(),
	duration_ms: z.number().int().nonnegative().optional(),
	created_at: z.number().int()
})
type FunctionCallOutputItem = z.infer<typeof FunctionCallOutputItemSchema>

const ConversationItemSchema = z.discriminatedUnion("type", [
	MessageItemSchema,
	ReasoningItemSchema,
	FunctionCallItemSchema,
	FunctionCallOutputItemSchema
])
type ConversationItem = z.infer<typeof ConversationItemSchema>

export {
	ConversationItemSchema,
	FunctionCallItemSchema,
	FunctionCallOutputItemSchema,
	MessageContentPartSchema,
	MessageItemSchema,
	ReasoningItemSchema
}
export type {
	ConversationItem,
	FunctionCallItem,
	FunctionCallOutputItem,
	MessageContentPart,
	MessageItem,
	ReasoningItem
}
