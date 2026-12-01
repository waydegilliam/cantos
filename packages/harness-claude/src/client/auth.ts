import { CLAUDE_CODE_VERSION, type SubscriptionIdentity } from "#/client/subscription-wire.ts"
import { z } from "zod"

import type { ProviderAccountCredential } from "@cantos/core"
import { generatePkce } from "@cantos/harness-runtime"

const CLAUDE_BETA_FEATURES = [
	"claude-code-20250219",
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"per-turn-control-2026-07-01",
	"mid-conversation-tool-changes-2026-07-01",
	"thinking-token-count-2026-05-13",
	"effort-2025-11-24"
].join(",")
const CLAUDE_USER_AGENT = `claude-cli/${CLAUDE_CODE_VERSION} (external, sdk-cli)`
const OAUTH_AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize"
const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
const OAUTH_MANUAL_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback"
const OAUTH_SCOPES = [
	"org:create_api_key",
	"user:profile",
	"user:inference",
	"user:sessions:claude_code",
	"user:mcp_servers",
	"user:file_upload",
	"user:plugins"
]
const REFRESH_MARGIN_MS = 5 * 60 * 1000

const ClaudeTokenResponse = z.object({
	access_token: z.string(),
	refresh_token: z.string().optional(),
	expires_in: z.number().optional()
})

/** Resolved Claude request authentication and target endpoint. */
interface ResolvedClaudeAuth {
	mode: "api-key" | "subscription"
	endpoint: string
	headers: Record<string, string>
	identity?: SubscriptionIdentity
}

interface ClaudeOauthTokenResult {
	accessToken: string
	refreshToken?: string
	expiresAt: number
}

/**
 * Starts a standalone Claude subscription OAuth PKCE authorization flow.
 *
 * Uses the manual callback redirect URI (`platform.claude.com/oauth/code/callback`)
 * so headless and browser-based callers can complete login without binding a
 * local port, returning `verifier` and `state` to pass to `completeClaudeSubscriptionLogin`.
 */
function startClaudeSubscriptionLogin(): { authorizeUrl: string; verifier: string; state: string } {
	const pkce = generatePkce()
	const url = new URL(OAUTH_AUTHORIZE_URL)
	url.search = new URLSearchParams({
		code: "true",
		client_id: OAUTH_CLIENT_ID,
		response_type: "code",
		redirect_uri: OAUTH_MANUAL_REDIRECT_URI,
		scope: OAUTH_SCOPES.join(" "),
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		state: pkce.state
	}).toString()
	return { authorizeUrl: url.toString(), verifier: pkce.verifier, state: pkce.state }
}

/**
 * Exchanges a Claude OAuth authorization code for access and refresh tokens.
 *
 * Strips any trailing `#state` fragment from pasted callback codes so manual
 * copy-paste flows do not fail token exchange with `invalid_grant`.
 *
 * @throws {Error} When the OAuth token endpoint returns a non-2xx status.
 */
async function completeClaudeSubscriptionLogin(opts: {
	code: string
	verifier: string
	state: string
	fetchImpl?: typeof fetch
}): Promise<ClaudeOauthTokenResult> {
	const doFetch = opts.fetchImpl ?? fetch
	const cleanCode = opts.code.trim().split("#")[0] ?? opts.code.trim()
	const response = await doFetch(OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "authorization_code",
			code: cleanCode,
			state: opts.state,
			client_id: OAUTH_CLIENT_ID,
			redirect_uri: OAUTH_MANUAL_REDIRECT_URI,
			code_verifier: opts.verifier
		})
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`Claude OAuth exchange failed (${response.status}): ${detail}`)
	}
	const parsed = ClaudeTokenResponse.parse(await response.json())
	return {
		accessToken: parsed.access_token,
		refreshToken: parsed.refresh_token,
		expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000
	}
}

async function refreshClaudeOauthToken(refreshToken: string, doFetch: typeof fetch): Promise<ClaudeOauthTokenResult> {
	const response = await doFetch(OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: OAUTH_CLIENT_ID
		})
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`Claude OAuth token refresh failed (${response.status}): ${detail}`)
	}
	const parsed = ClaudeTokenResponse.parse(await response.json())
	return {
		accessToken: parsed.access_token,
		refreshToken: parsed.refresh_token ?? refreshToken,
		expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000
	}
}

/**
 * Resolves a per-turn `ProviderAccountCredential` into Claude wire auth headers.
 *
 * Proactively refreshes expiring OAuth tokens (within 5 minutes of expiry) and
 * invokes `onTokenRefresh` so callers persist rotated tokens; also injects the
 * `oauth-2025-04-20` beta flag required by Anthropic's subscription endpoint.
 */
async function resolveClaudeCredential(
	credential: ProviderAccountCredential,
	fetchImpl: typeof fetch = fetch
): Promise<ResolvedClaudeAuth> {
	if (credential.type === "api_key") {
		const baseUrl = (credential.baseUrl ?? "https://api.anthropic.com").replace(/\/$/u, "")
		return {
			mode: "api-key",
			endpoint: `${baseUrl}/v1/messages?beta=true`,
			headers: {
				"x-api-key": credential.apiKey,
				"anthropic-version": "2023-06-01",
				"anthropic-beta": CLAUDE_BETA_FEATURES,
				"anthropic-dangerous-direct-browser-access": "true",
				"user-agent": CLAUDE_USER_AGENT,
				"x-app": "cli"
			}
		}
	}

	let { accessToken } = credential
	const expiresAt = credential.expiresAt ?? Number.POSITIVE_INFINITY
	if (expiresAt <= Date.now() + REFRESH_MARGIN_MS && credential.refreshToken !== undefined) {
		const refreshed = await refreshClaudeOauthToken(credential.refreshToken, fetchImpl)
		;({ accessToken } = refreshed)
		await credential.onTokenRefresh?.({
			accessToken: refreshed.accessToken,
			refreshToken: refreshed.refreshToken,
			expiresAt: refreshed.expiresAt
		})
	}

	return {
		mode: "subscription",
		endpoint: "https://api.anthropic.com/v1/messages?beta=true",
		headers: {
			authorization: `Bearer ${accessToken}`,
			"anthropic-version": "2023-06-01",
			"anthropic-beta": `oauth-2025-04-20,${CLAUDE_BETA_FEATURES}`,
			"anthropic-dangerous-direct-browser-access": "true",
			"user-agent": CLAUDE_USER_AGENT,
			"x-app": "cli"
		},
		identity: { accountUuid: credential.providerAccountId }
	}
}

export {
	completeClaudeSubscriptionLogin,
	refreshClaudeOauthToken,
	resolveClaudeCredential,
	startClaudeSubscriptionLogin
}
export type { ClaudeOauthTokenResult, ResolvedClaudeAuth }
