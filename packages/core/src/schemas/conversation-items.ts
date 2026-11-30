import { z } from "zod"

import { Provider } from "./provider.ts"

const MessageContentPart = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input_text"), text: z.string() }),
	z.object({ type: z.literal("output_text"), text: z.string() })
])
type MessageContentPart = z.infer<typeof MessageContentPart>

const ModelAttributionFields = {
	provider: Provider,
	account_id: z.string(),
	model: z.string(),
	created_at: z.number().int()
}

const ConversationItemBaseFields = {
	id: z.string(),
	type: z.literal("message"),
	content: z.array(MessageContentPart)
}

const ConversationMessageItem = z.discriminatedUnion("role", [
	z.object({
		...ConversationItemBaseFields,
		role: z.enum(["user", "system", "developer"]),
		created_at: z.number().int()
	}),
	z.object({
		...ConversationItemBaseFields,
		role: z.literal("assistant"),
		...ModelAttributionFields
	})
])
type ConversationMessageItem = z.infer<typeof ConversationMessageItem>

const ConversationReasoningItem = z.object({
	id: z.string(),
	type: z.literal("reasoning"),
	summary: z.string(),
	signature: z.string().optional(),
	...ModelAttributionFields
})
type ConversationReasoningItem = z.infer<typeof ConversationReasoningItem>

const ConversationFunctionCallItem = z.object({
	id: z.string(),
	type: z.literal("function_call"),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string(),
	is_custom: z.boolean().optional(),
	...ModelAttributionFields
})
type ConversationFunctionCallItem = z.infer<typeof ConversationFunctionCallItem>

const ConversationFunctionCallOutputItem = z.object({
	id: z.string(),
	type: z.literal("function_call_output"),
	call_id: z.string(),
	output: z.string(),
	is_error: z.boolean().optional(),
	duration_ms: z.number().int().nonnegative().optional(),
	created_at: z.number().int()
})
type ConversationFunctionCallOutputItem = z.infer<typeof ConversationFunctionCallOutputItem>

const ConversationItem = z.discriminatedUnion("type", [
	ConversationMessageItem,
	ConversationReasoningItem,
	ConversationFunctionCallItem,
	ConversationFunctionCallOutputItem
])
type ConversationItem = z.infer<typeof ConversationItem>

export {
	ConversationItem,
	ConversationFunctionCallItem,
	ConversationFunctionCallOutputItem,
	MessageContentPart,
	ConversationMessageItem,
	ConversationReasoningItem
}
