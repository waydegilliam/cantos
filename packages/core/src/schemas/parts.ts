import { z } from "zod"

import { HarnessIdSchema } from "./harness.ts"

const RequestPartSchema = z.discriminatedUnion("partKind", [
	z.object({
		partKind: z.literal("user-prompt"),
		text: z.string(),
		targetHarness: HarnessIdSchema.optional()
	}),
	z.object({
		partKind: z.literal("attachment"),
		mediaType: z.string(),
		uri: z.string(),
		name: z.string().optional()
	}),
	z.object({
		partKind: z.literal("handoff-context"),
		fromHarnesses: z.array(HarnessIdSchema),
		content: z.string()
	})
])
type RequestPart = z.infer<typeof RequestPartSchema>

const PromotedToolKindSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("shell"),
		command: z.string(),
		cwd: z.string().optional()
	}),
	z.object({
		kind: z.literal("file_edit"),
		path: z.string(),
		diff: z.string().optional()
	}),
	z.object({
		kind: z.literal("file_read"),
		path: z.string()
	}),
	z.object({
		kind: z.literal("search"),
		query: z.string()
	}),
	z.object({
		kind: z.literal("child_thread"),
		childThreadId: z.string().optional(),
		prompt: z.string().optional()
	}),
	z.object({
		kind: z.literal("other")
	})
])
type PromotedToolKind = z.infer<typeof PromotedToolKindSchema>

const ResponsePartSchema = z.discriminatedUnion("partKind", [
	z.object({
		partKind: z.literal("text"),
		partKey: z.string(),
		content: z.string()
	}),
	z.object({
		partKind: z.literal("thinking"),
		partKey: z.string(),
		content: z.string(),
		signature: z.string().optional(),
		harnessId: HarnessIdSchema
	}),
	z.object({
		partKind: z.literal("harness-tool-call"),
		partKey: z.string(),
		callId: z.string(),
		toolKind: PromotedToolKindSchema,
		rawName: z.string(),
		rawArgs: z.unknown()
	}),
	z.object({
		partKind: z.literal("harness-tool-return"),
		partKey: z.string(),
		callId: z.string(),
		content: z.unknown(),
		isError: z.boolean().optional(),
		durationMs: z.number().optional()
	})
])
type ResponsePart = z.infer<typeof ResponsePartSchema>

export { PromotedToolKindSchema, RequestPartSchema, ResponsePartSchema }
export type { PromotedToolKind, RequestPart, ResponsePart }
