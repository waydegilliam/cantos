import { z } from "zod"

import type { ProviderAccountCredential } from "@cantos/core"
import { generatePkce, startLoopbackCallbackServer } from "@cantos/harness-runtime"

const AUTH_ISSUER = "https://auth.openai.com"
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const OAUTH_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke"
const CALLBACK_PATH = "/auth/callback"
const CALLBACK_PORTS = [1455, 1457] as const
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex"
const OPENAI_API_BASE_URL = "https://api.openai.com/v1"

const JwtClaimsSchema = z.looseObject({
	email: z.string().optional(),
	"https://api.openai.com/auth": z.object({ chatgpt_account_id: z.string().optional() }).optional()
})

const TokenResponseSchema = z.object({
	access_token: z.string(),
	refresh_token: z.string().optional(),
	id_token: z.string().optional(),
	expires_in: z.number().optional()
})

/** Resolved Codex authentication, headers, and endpoint base URL. */
interface ResolvedCodexAuth {
	mode: "api-key" | "chatgpt"
	baseUrl: string
	bearer: string
	accountId?: string
	fedramp?: boolean
}

interface CodexOauthTokenResult {
	accessToken: string
	refreshToken?: string
	expiresAt: number
	providerAccountId?: string
	email?: string
}

function extractJwtClaims(jwt: string | undefined): { providerAccountId?: string; email?: string } {
	const segment = jwt?.split(".")[1]
	if (segment === undefined) {
		return {}
	}
	try {
		const parsed = JwtClaimsSchema.safeParse(JSON.parse(Buffer.from(segment, "base64url").toString("utf8")))
		if (!parsed.success) {
			return {}
		}
		const accountId = parsed.data["https://api.openai.com/auth"]?.chatgpt_account_id
		return {
			providerAccountId: accountId !== undefined && accountId.length > 0 ? accountId : undefined,
			email: parsed.data.email
		}
	} catch {
		return {}
	}
}

async function exchangeOauthToken(
	params: URLSearchParams,
	doFetch: typeof fetch,
	fallbackRefreshToken?: string
): Promise<CodexOauthTokenResult> {
	const response = await doFetch(`${AUTH_ISSUER}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: params.toString()
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`ChatGPT OAuth token request failed (${response.status}): ${detail}`)
	}
	const parsed = TokenResponseSchema.parse(await response.json())
	const claims = extractJwtClaims(parsed.id_token ?? parsed.access_token)
	return {
		accessToken: parsed.access_token,
		refreshToken: parsed.refresh_token ?? fallbackRefreshToken,
		expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000,
		providerAccountId: claims.providerAccountId,
		email: claims.email
	}
}

/**
 * Starts a ChatGPT / Codex OAuth PKCE loopback login flow on ports 1455/1457.
 *
 * Binds the local callback server before returning `authorizeUrl` so the
 * browser redirect cannot race listener startup, and verifies `state` on
 * callback before exchanging the code for tokens.
 */
async function startChatGptLogin(opts: { fetchImpl?: typeof fetch } = {}): Promise<{
	authorizeUrl: string
	complete: (timeoutMs?: number) => Promise<CodexOauthTokenResult>
	cancel: () => Promise<void>
}> {
	const pkce = generatePkce()
	const server = await startLoopbackCallbackServer(CALLBACK_PATH, CALLBACK_PORTS)
	const url = new URL(`${AUTH_ISSUER}/oauth/authorize`)
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: OAUTH_CLIENT_ID,
		redirect_uri: server.redirectUri,
		scope: OAUTH_SCOPE,
		code_challenge: pkce.challenge,
		code_challenge_method: "S256",
		state: pkce.state,
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true"
	}).toString()

	const doFetch = opts.fetchImpl ?? fetch
	return {
		authorizeUrl: url.toString(),
		cancel: () => server.close(),
		async complete(timeoutMs = 300_000) {
			const callback = await server.waitForCallback(timeoutMs)
			if (callback.state !== pkce.state) {
				throw new Error("ChatGPT OAuth state mismatch")
			}
			return exchangeOauthToken(
				new URLSearchParams({
					grant_type: "authorization_code",
					code: callback.code,
					redirect_uri: server.redirectUri,
					client_id: OAUTH_CLIENT_ID,
					code_verifier: pkce.verifier
				}),
				doFetch
			)
		}
	}
}

function refreshChatGptToken(refreshToken: string, doFetch: typeof fetch): Promise<CodexOauthTokenResult> {
	return exchangeOauthToken(
		new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: OAUTH_CLIENT_ID
		}),
		doFetch,
		refreshToken
	)
}

async function resolveOauthCredential(
	credential: Extract<ProviderAccountCredential, { type: "oauth" }>,
	fetchImpl: typeof fetch
): Promise<ResolvedCodexAuth> {
	let { accessToken, providerAccountId } = credential
	const expiresAt = credential.expiresAt ?? Number.POSITIVE_INFINITY
	if (expiresAt <= Date.now() + REFRESH_MARGIN_MS && credential.refreshToken !== undefined) {
		const refreshed = await refreshChatGptToken(credential.refreshToken, fetchImpl)
		;({ accessToken } = refreshed)
		providerAccountId = refreshed.providerAccountId ?? providerAccountId
		await credential.onTokenRefresh?.({
			accessToken: refreshed.accessToken,
			refreshToken: refreshed.refreshToken,
			expiresAt: refreshed.expiresAt,
			providerAccountId
		})
	}
	return {
		mode: "chatgpt",
		baseUrl: CHATGPT_BASE_URL,
		bearer: accessToken,
		accountId: providerAccountId ?? extractJwtClaims(accessToken).providerAccountId
	}
}

/**
 * Resolves a per-turn `ProviderAccountCredential` into Codex wire auth.
 *
 * Proactively refreshes expiring ChatGPT OAuth tokens (within 5 minutes of
 * expiry), persists rotated tokens via `onTokenRefresh`, and extracts
 * `chatgpt_account_id` from JWT claims when not explicitly stored.
 */
function resolveCodexCredential(
	credential: ProviderAccountCredential,
	fetchImpl: typeof fetch = fetch
): Promise<ResolvedCodexAuth> {
	if (credential.type === "api_key") {
		const baseUrl = (credential.baseUrl ?? OPENAI_API_BASE_URL).replace(/\/$/u, "")
		return Promise.resolve({ mode: "api-key", baseUrl, bearer: credential.apiKey })
	}
	return resolveOauthCredential(credential, fetchImpl)
}

export { refreshChatGptToken, resolveCodexCredential, startChatGptLogin }
export type { CodexOauthTokenResult, ResolvedCodexAuth }
