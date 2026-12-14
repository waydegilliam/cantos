import { z } from "zod"

import { ModelId } from "./model.ts"
import { Provider } from "./provider.ts"

const ConversationItemMessageContentPart = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input_text"), text: z.string() }),
	z.object({ type: z.literal("output_text"), text: z.string() })
])
type ConversationItemMessageContentPart = z.infer<typeof ConversationItemMessageContentPart>

const ConversationItemProvider = z.object({
	type: Provider,
	model: ModelId,
	account_id: z.string()
})
type ConversationItemProvider = z.infer<typeof ConversationItemProvider>

const ConversationItemMessage = z.discriminatedUnion("role", [
	z.object({
		id: z.string(),
		type: z.literal("message"),
		role: z.enum(["user", "system", "developer"]),
		content: z.array(ConversationItemMessageContentPart),
		created_at: z.number().int()
	}),
	z.object({
		id: z.string(),
		type: z.literal("message"),
		role: z.literal("assistant"),
		content: z.array(ConversationItemMessageContentPart),
		provider: ConversationItemProvider,
		created_at: z.number().int()
	})
])
type ConversationItemMessage = z.infer<typeof ConversationItemMessage>

const ConversationItemReasoning = z.object({
	id: z.string(),
	type: z.literal("reasoning"),
	summary: z.string(),
	signature: z.string().optional(),
	redacted_data: z.string().optional(),
	provider: ConversationItemProvider,
	created_at: z.number().int()
})
type ConversationItemReasoning = z.infer<typeof ConversationItemReasoning>

const ConversationItemFunctionCall = z.object({
	id: z.string(),
	type: z.literal("function_call"),
	call_id: z.string(),
	name: z.string(),
	arguments: z.string(),
	is_custom: z.boolean().optional(),
	provider: ConversationItemProvider,
	created_at: z.number().int()
})
type ConversationItemFunctionCall = z.infer<typeof ConversationItemFunctionCall>

const ConversationItemFunctionCallOutput = z.object({
	id: z.string(),
	type: z.literal("function_call_output"),
	call_id: z.string(),
	output: z.string(),
	is_error: z.boolean().optional(),
	duration_ms: z.number().int().nonnegative().optional(),
	created_at: z.number().int()
})
type ConversationItemFunctionCallOutput = z.infer<typeof ConversationItemFunctionCallOutput>

const ConversationItem = z.discriminatedUnion("type", [
	ConversationItemMessage,
	ConversationItemReasoning,
	ConversationItemFunctionCall,
	ConversationItemFunctionCallOutput
])
type ConversationItem = z.infer<typeof ConversationItem>

export {
	ConversationItem,
	ConversationItemFunctionCall,
	ConversationItemFunctionCallOutput,
	ConversationItemMessage,
	ConversationItemMessageContentPart,
	ConversationItemProvider,
	ConversationItemReasoning
}
