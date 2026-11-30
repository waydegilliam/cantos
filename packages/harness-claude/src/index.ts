export { createClaudeHarnessAdapter, type ClaudeHarnessAdapterOptions, type ClaudeSessionState } from "./adapter.ts"
export {
	ClaudeAuthProvider,
	completeClaudeSubscriptionLogin,
	startClaudeSubscriptionLogin,
	type ClaudeAuthConfig,
	type ClaudeAuthMode,
	type ClaudeCodeOauthBlob,
	type ResolvedClaudeAuth
} from "./client/auth.ts"
export {
	streamClaudeMessage,
	type ClaudeContentBlock,
	type ClaudeMessage,
	type ClaudeMessageResult,
	type ClaudeStreamCallbacks,
	type ClaudeTextBlock,
	type ClaudeThinkingBlock,
	type ClaudeToolDefinition,
	type ClaudeToolResultBlock,
	type ClaudeToolUseBlock,
	type SendClaudeMessageOptions
} from "./client/messages.ts"
export {
	buildSubscriptionMetadata,
	canonicalStringify,
	CLAUDE_CODE_VERSION,
	CLAUDE_IDENTITY,
	computeFingerprint,
	encodeSubscriptionWireBody,
	padForGzip,
	type ClaudeMessageLike,
	type SubscriptionIdentity,
	type SystemBlock
} from "./client/subscription-wire.ts"
export { xxh64 } from "./client/xxh64.ts"
export { buildClaudeSystemBlocks, loadCompactPrompt, loadUpstreamSystemBlocks } from "./prompts.ts"
export { executeClaudeTool, getNativeClaudeTools, loadUpstreamToolDefinitions } from "./tools/registry.ts"
