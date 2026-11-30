import { z } from "zod"

import { ModelId } from "./provider-model.ts"
import { Provider } from "./provider.ts"

const MessageContentPart = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input_text"), text: z.string() }),
	z.object({ type: z.literal("output_text"), text: z.string() })
])
type MessageContentPart = z.infer<typeof MessageContentPart>

const ConversationItemProvider = z.object({
	type: Provider,
	model: ModelId,
	account_id: z.string()
})
type ConversationItemProvider = z.infer<typeof ConversationItemProvider>

const ConversationMessageItem = z.discriminatedUnion("role", [
	z.object({
		id: z.string(),
		type: z.literal("message"),
		role: z.enum(["user", "system", "developer"]),
		content: z.array(MessageContentPart),
		created_at: z.number().int()
	}),
	z.object({
		id: z.string(),
		type: z.literal("message"),
		role: z.literal("assistant"),
		content: z.array(MessageContentPart),
		provider: ConversationItemProvider,
		created_at: z.number().int()
	})
])
type ConversationMessageItem = z.infer<typeof ConversationMessageItem>

const ConversationReasoningItem = z.object({
	id: z.string(),
	type: z.literal("reasoning"),
	summary: z.string(),
	signature: z.string().optional(),
	provider: ConversationItemProvider,
	created_at: z.number().int()
})
type ConversationReasoningItem = z.infer<typeof ConversationReasoningItem>

const ConversationFunctionCallItem = z.object({
	id: z.string(),
	type: z.literal("function_call"),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string(),
	is_custom: z.boolean().optional(),
	provider: ConversationItemProvider,
	created_at: z.number().int()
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
	ConversationFunctionCallItem,
	ConversationFunctionCallOutputItem,
	ConversationItem,
	ConversationItemProvider,
	ConversationMessageItem,
	ConversationReasoningItem,
	MessageContentPart
}
