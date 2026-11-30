import type { ResponseStreamEvent } from "./schemas/events.ts"
import type { ConversationItem } from "./schemas/conversation-items.ts"
import type { ProviderKind, ThinkingLevel } from "./schemas/provider.ts"

/** Rotated OAuth tokens reported back to the account store after a refresh. */
interface RefreshedOauthTokens {
	accessToken: string
	refreshToken?: string
	expiresAt?: number
	externalAccountId?: string
}

/** Resolved per-turn provider credential supplied by the server's account store. */
type AccountCredential =
	| {
			kind: "api_key"
			apiKey: string
			baseUrl?: string
	  }
	| {
			kind: "oauth"
			accessToken: string
			refreshToken?: string
			expiresAt?: number
			externalAccountId?: string
			onTokenRefresh?: (updated: RefreshedOauthTokens) => Promise<void>
	  }

/** Exit status and captured output from a virtual shell command. */
interface VirtualExecResult {
	stdout: string
	stderr: string
	exitCode: number
}

/** Isolated virtual filesystem and shell surface exposed to harnesses. */
interface VirtualToolEnvironment {
	readonly rootDir: string
	exec: (command: string, opts?: { cwd?: string; timeoutMs?: number }) => Promise<VirtualExecResult>
	readFile: (path: string) => Promise<string>
	writeFile: (path: string, content: string) => Promise<void>
	listFiles: (dir?: string) => Promise<string[]>
}

/** Inputs passed to an emulated harness adapter for a single response run. */
interface RunResponseContext {
	readonly responseId: string
	readonly conversationId: string
	readonly accountId: string
	readonly credential: AccountCredential
	readonly history: readonly ConversationItem[]
	readonly model?: string
	readonly thinking?: ThinkingLevel
	readonly virtualEnv: VirtualToolEnvironment
	readonly abortSignal: AbortSignal
}

/** Emulated native harness contract streaming OpenAI Responses-API-style events. */
interface HarnessAdapter {
	readonly id: ProviderKind
	streamResponse: (ctx: RunResponseContext) => AsyncIterable<ResponseStreamEvent>
}

export type {
	AccountCredential,
	HarnessAdapter,
	RefreshedOauthTokens,
	RunResponseContext,
	VirtualExecResult,
	VirtualToolEnvironment
}
