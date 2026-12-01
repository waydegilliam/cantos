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

function decodeJwtPayload(jwt: string | undefined): Record<string, unknown> | undefined {
	if (jwt === undefined) {
		return undefined
	}
	const parts = jwt.split(".")
	if (parts.length < 2 || parts[1] === undefined) {
		return undefined
	}
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>
	} catch {
		return undefined
	}
}

function extractJwtClaims(jwt: string | undefined): { providerAccountId?: string; email?: string } {
	const payload = decodeJwtPayload(jwt)
	if (payload === undefined) {
		return {}
	}
	const authClaim = payload["https://api.openai.com/auth"] as Record<string, unknown> | undefined
	const accountId = authClaim?.chatgpt_account_id
	const { email } = payload
	return {
		providerAccountId: typeof accountId === "string" && accountId.length > 0 ? accountId : undefined,
		email: typeof email === "string" && email.length > 0 ? email : undefined
	}
}

/** Starts a ChatGPT / Codex OAuth PKCE loopback login flow (ports 1455/1457). */
async function startChatGptLogin(opts: { fetchImpl?: typeof fetch } = {}): Promise<{
	authorizeUrl: string
	complete: (timeoutMs?: number) => Promise<CodexOauthTokenResult>
	cancel: () => Promise<void>
}> {
	const pkce = generatePkce()
	const server = await startLoopbackCallbackServer(CALLBACK_PATH, CALLBACK_PORTS)
	const url = new URL(`${AUTH_ISSUER}/oauth/authorize`)
	url.searchParams.set("response_type", "code")
	url.searchParams.set("client_id", OAUTH_CLIENT_ID)
	url.searchParams.set("redirect_uri", server.redirectUri)
	url.searchParams.set("scope", OAUTH_SCOPE)
	url.searchParams.set("code_challenge", pkce.challenge)
	url.searchParams.set("code_challenge_method", "S256")
	url.searchParams.set("state", pkce.state)
	url.searchParams.set("id_token_add_organizations", "true")
	url.searchParams.set("codex_cli_simplified_flow", "true")

	const doFetch = opts.fetchImpl ?? fetch
	return {
		authorizeUrl: url.toString(),
		cancel: () => server.close(),
		async complete(timeoutMs = 300_000) {
			const callback = await server.waitForCallback(timeoutMs)
			if (callback.state !== pkce.state) {
				throw new Error("ChatGPT OAuth state mismatch")
			}
			const body = new URLSearchParams({
				grant_type: "authorization_code",
				code: callback.code,
				redirect_uri: server.redirectUri,
				client_id: OAUTH_CLIENT_ID,
				code_verifier: pkce.verifier
			})
			const response = await doFetch(`${AUTH_ISSUER}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: body.toString()
			})
			if (!response.ok) {
				const detail = await response.text().catch(() => "")
				throw new Error(`ChatGPT OAuth token exchange failed (${response.status}): ${detail}`)
			}
			const parsed = (await response.json()) as {
				access_token: string
				refresh_token?: string
				id_token?: string
				expires_in?: number
			}
			const claims = extractJwtClaims(parsed.id_token ?? parsed.access_token)
			return {
				accessToken: parsed.access_token,
				refreshToken: parsed.refresh_token,
				expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000,
				providerAccountId: claims.providerAccountId,
				email: claims.email
			}
		}
	}
}

async function refreshChatGptToken(refreshToken: string, doFetch: typeof fetch): Promise<CodexOauthTokenResult> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: refreshToken,
		client_id: OAUTH_CLIENT_ID
	})
	const response = await doFetch(`${AUTH_ISSUER}/oauth/token`, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString()
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`ChatGPT OAuth refresh failed (${response.status}): ${detail}`)
	}
	const parsed = (await response.json()) as {
		access_token: string
		refresh_token?: string
		id_token?: string
		expires_in?: number
	}
	const claims = extractJwtClaims(parsed.id_token ?? parsed.access_token)
	return {
		accessToken: parsed.access_token,
		refreshToken: parsed.refresh_token ?? refreshToken,
		expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000,
		providerAccountId: claims.providerAccountId,
		email: claims.email
	}
}

/** Resolves a per-turn ProviderAccountCredential (API key or OAuth with auto-refresh) into Codex wire auth. */
async function resolveCodexCredential(
	credential: ProviderAccountCredential,
	fetchImpl: typeof fetch = fetch
): Promise<ResolvedCodexAuth> {
	if (credential.type === "api_key") {
		const baseUrl = (credential.baseUrl ?? OPENAI_API_BASE_URL).replace(/\/$/u, "")
		return { mode: "api-key", baseUrl, bearer: credential.apiKey }
	}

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

export { refreshChatGptToken, resolveCodexCredential, startChatGptLogin }
export type { CodexOauthTokenResult, ResolvedCodexAuth }
