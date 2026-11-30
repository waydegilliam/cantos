import { z } from "zod"

import { ProviderKind } from "./provider.ts"

const MessageContentPart = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input_text"), text: z.string() }),
	z.object({ type: z.literal("output_text"), text: z.string() })
])
type MessageContentPart = z.infer<typeof MessageContentPart>

const ModelAttributionFields = {
	provider: ProviderKind,
	account_id: z.string(),
	model: z.string(),
	created_at: z.number().int()
}

const BaseMessageFields = {
	id: z.string(),
	type: z.literal("message"),
	content: z.array(MessageContentPart)
}

const MessageItem = z.discriminatedUnion("role", [
	z.object({
		...BaseMessageFields,
		role: z.enum(["user", "system", "developer"]),
		created_at: z.number().int()
	}),
	z.object({
		...BaseMessageFields,
		role: z.literal("assistant"),
		...ModelAttributionFields
	})
])
type MessageItem = z.infer<typeof MessageItem>

const ReasoningItem = z.object({
	id: z.string(),
	type: z.literal("reasoning"),
	summary: z.string(),
	signature: z.string().optional(),
	...ModelAttributionFields
})
type ReasoningItem = z.infer<typeof ReasoningItem>

const FunctionCallItem = z.object({
	id: z.string(),
	type: z.literal("function_call"),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string(),
	is_custom: z.boolean().optional(),
	...ModelAttributionFields
})
type FunctionCallItem = z.infer<typeof FunctionCallItem>

const FunctionCallOutputItem = z.object({
	id: z.string(),
	type: z.literal("function_call_output"),
	call_id: z.string(),
	output: z.string(),
	is_error: z.boolean().optional(),
	duration_ms: z.number().int().nonnegative().optional(),
	created_at: z.number().int()
})
type FunctionCallOutputItem = z.infer<typeof FunctionCallOutputItem>

const ConversationItem = z.discriminatedUnion("type", [
	MessageItem,
	ReasoningItem,
	FunctionCallItem,
	FunctionCallOutputItem
])
type ConversationItem = z.infer<typeof ConversationItem>

export {
	ConversationItem,
	FunctionCallItem,
	FunctionCallOutputItem,
	MessageContentPart,
	MessageItem,
	ReasoningItem
}
