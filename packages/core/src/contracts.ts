import type { ConversationItem } from "./schemas/conversation-item.ts"
import type { ModelThinkingLevel } from "./schemas/model.ts"
import type { Provider } from "./schemas/provider.ts"
import type { ResponseStreamEvent } from "./schemas/response.ts"

/** Rotated OAuth tokens reported back to the account store after a refresh. */
interface ProviderAccountOauthTokens {
	accessToken: string
	refreshToken?: string
	expiresAt?: number
	providerAccountId?: string
}

/** Resolved per-turn provider credential supplied by the server's account store. */
type ProviderAccountCredential =
	| {
			type: "api_key"
			apiKey: string
			baseUrl?: string
	  }
	| {
			type: "oauth"
			accessToken: string
			refreshToken?: string
			expiresAt?: number
			providerAccountId?: string
			onTokenRefresh?: (updated: ProviderAccountOauthTokens) => Promise<void>
	  }

/** Exit status and captured output from a virtual shell command. */
interface HarnessToolExecResult {
	stdout: string
	stderr: string
	exitCode: number
}

/** Isolated virtual filesystem and shell surface exposed to harnesses. */
interface HarnessToolEnvironment {
	readonly rootDir: string
	exec: (command: string, opts?: { cwd?: string; timeoutMs?: number }) => Promise<HarnessToolExecResult>
	readFile: (path: string) => Promise<string>
	writeFile: (path: string, content: string) => Promise<void>
	listFiles: (dir?: string) => Promise<string[]>
}

/** Inputs passed to an emulated harness adapter for a single response run. */
interface HarnessRunContext {
	readonly responseId: string
	readonly conversationId: string
	readonly accountId: string
	readonly credential: ProviderAccountCredential
	readonly history: readonly ConversationItem[]
	readonly model?: string
	readonly thinking?: ModelThinkingLevel
	readonly virtualEnv: HarnessToolEnvironment
	readonly abortSignal: AbortSignal
}

/** Emulated native harness contract streaming OpenAI Responses-API-style events. */
interface HarnessAdapter {
	readonly id: Provider
	streamResponse: (ctx: HarnessRunContext) => AsyncIterable<ResponseStreamEvent>
}

export type {
	HarnessAdapter,
	HarnessRunContext,
	HarnessToolEnvironment,
	HarnessToolExecResult,
	ProviderAccountCredential,
	ProviderAccountOauthTokens
}
