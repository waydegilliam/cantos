import type { ControlSignal, TurnStreamEvent } from "./schemas/events.ts"
import type { ExecutionTier, HarnessId, ThinkingLevel } from "./schemas/harness.ts"
import type { TurnRequest } from "./schemas/thread-items.ts"

/** Ephemeral stream event paired with its bus-assigned cursor ID. */
interface StreamEventEnvelope {
	id: string
	event: TurnStreamEvent
}

/** Ephemeral live event plane for streaming turn deltas and control signals. */
interface LiveEventBus {
	publishStreamEvent: (threadId: string, event: TurnStreamEvent) => Promise<string>
	readStreamEvents: (threadId: string, afterId?: string) => Promise<StreamEventEnvelope[]>
	subscribeStreamEvents: (
		threadId: string,
		onEvent: (envelope: StreamEventEnvelope) => void
	) => Promise<() => Promise<void>>
	publishControl: (threadId: string, signal: ControlSignal) => Promise<void>
	subscribeControl: (threadId: string, onSignal: (signal: ControlSignal) => void) => Promise<() => Promise<void>>
	close: () => Promise<void>
}

/** Exit status and captured output from a Tier 1 virtual shell command. */
interface VirtualExecResult {
	stdout: string
	stderr: string
	exitCode: number
}

/** Isolated Tier 1 virtual filesystem and shell surface exposed to harnesses. */
interface VirtualToolEnvironment {
	readonly rootDir: string
	exec: (command: string, opts?: { cwd?: string; timeoutMs?: number }) => Promise<VirtualExecResult>
	readFile: (path: string) => Promise<string>
	writeFile: (path: string, content: string) => Promise<void>
	listFiles: (dir?: string) => Promise<string[]>
}

/** Inputs and handles supplied to a harness adapter for a single turn. */
interface TurnExecutionContext {
	readonly runId: string
	readonly turnId: string
	readonly threadId: string
	readonly spaceId: string
	readonly harnessId: HarnessId
	readonly executionTier: ExecutionTier
	readonly request: TurnRequest
	readonly handoffContext?: string
	readonly nativeSessionId?: string
	readonly modelId?: string
	readonly thinking?: ThinkingLevel
	readonly accountId?: string
	readonly virtualEnv: VirtualToolEnvironment
	readonly abortSignal: AbortSignal
}

/** Adapter contract wrapping a native agent harness behind canonical stream events. */
interface HarnessAdapter {
	readonly id: HarnessId
	streamTurn: (ctx: TurnExecutionContext) => AsyncIterable<TurnStreamEvent>
	steer?: (runId: string, prompt: TurnRequest) => Promise<void>
	interrupt: (runId: string) => Promise<void>
}

export type {
	HarnessAdapter,
	LiveEventBus,
	StreamEventEnvelope,
	TurnExecutionContext,
	VirtualExecResult,
	VirtualToolEnvironment
}
