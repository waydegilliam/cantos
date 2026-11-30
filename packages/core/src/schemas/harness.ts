import { z } from "zod"

/** Supported native coding harnesses wrapped by Cantos. */
const HarnessIdSchema = z.enum(["claude", "codex", "antigravity", "pi"])
type HarnessId = z.infer<typeof HarnessIdSchema>

/** Execution isolation tier: server-hosted virtual runtime or full container sandbox. */
const ExecutionTierSchema = z.enum(["virtual", "sandbox"])
type ExecutionTier = z.infer<typeof ExecutionTierSchema>

/** Lifecycle state of a thread or turn response. */
const RunStateSchema = z.enum(["queued", "incomplete", "suspended", "complete", "interrupted", "failed"])
type RunState = z.infer<typeof RunStateSchema>

const TerminalRunStateSchema = z.enum(["complete", "interrupted", "failed"])
type TerminalRunState = z.infer<typeof TerminalRunStateSchema>

/** Configurable reasoning/thinking effort level passed to emulated harnesses. */
const ThinkingLevelSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"])
type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>

const TurnUsageSchema = z.object({
	inputTokens: z.number().int().nonnegative().optional(),
	outputTokens: z.number().int().nonnegative().optional(),
	cacheReadTokens: z.number().int().nonnegative().optional(),
	cacheWriteTokens: z.number().int().nonnegative().optional(),
	costUsd: z.number().nonnegative().optional()
})
type TurnUsage = z.infer<typeof TurnUsageSchema>

export {
	ExecutionTierSchema,
	HarnessIdSchema,
	RunStateSchema,
	TerminalRunStateSchema,
	ThinkingLevelSchema,
	TurnUsageSchema
}
export type { ExecutionTier, HarnessId, RunState, TerminalRunState, ThinkingLevel, TurnUsage }
