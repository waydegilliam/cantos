import { homedir } from "node:os"
import { join } from "node:path"

import {
	generatePkce,
	readJsonFile,
	SingleFlight,
	startLoopbackCallbackServer,
	writePrivateJsonFile
} from "@cantos/harness-runtime"

const AUTH_ISSUER = "https://auth.openai.com"
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const OAUTH_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke"
const CALLBACK_PATH = "/auth/callback"
const CALLBACK_PORTS = [1455, 1457] as const
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex"
const OPENAI_API_BASE_URL = "https://api.openai.com/v1"

type CodexAuthMode = "auto" | "api-key" | "chatgpt"

/** Resolved Codex authentication, headers, and endpoint base URL. */
interface ResolvedCodexAuth {
	mode: "api-key" | "chatgpt"
	baseUrl: string
	bearer: string
	accountId?: string
	fedramp?: boolean
}

interface CodexAuthFile {
	OPENAI_API_KEY?: string
	tokens?: {
		access_token?: string
		refresh_token?: string
		id_token?: string
		account_id?: string
		expires_at?: number
	}
}

interface CodexAuthConfig {
	mode?: CodexAuthMode
	apiKey?: string
	baseUrl?: string
	authFilePath?: string
	env?: Readonly<Record<string, string | undefined>>
	fetchImpl?: typeof fetch
}

function defaultAuthFilePath(env: Readonly<Record<string, string | undefined>>): string {
	const codexHome = env.CODEX_HOME
	if (codexHome !== undefined && codexHome.length > 0) {
		return join(codexHome, "auth.json")
	}
	return join(homedir(), ".codex", "auth.json")
}

function extractAccountIdFromJwt(jwt: string | undefined): string | undefined {
	if (jwt === undefined) {
		return undefined
	}
	const parts = jwt.split(".")
	if (parts.length < 2 || parts[1] === undefined) {
		return undefined
	}
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>
		const authClaim = payload["https://api.openai.com/auth"] as Record<string, unknown> | undefined
		const id = authClaim?.chatgpt_account_id
		return typeof id === "string" && id.length > 0 ? id : undefined
	} catch {
		return undefined
	}
}

/** Runs the ChatGPT / Codex OAuth PKCE loopback login flow and writes auth.json. */
async function startChatGptLogin(opts: { authFilePath?: string; fetchImpl?: typeof fetch } = {}): Promise<{
	authorizeUrl: string
	complete: (timeoutMs?: number) => Promise<CodexAuthFile>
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
			const authFile: CodexAuthFile = {
				tokens: {
					access_token: parsed.access_token,
					refresh_token: parsed.refresh_token,
					id_token: parsed.id_token,
					account_id: extractAccountIdFromJwt(parsed.id_token ?? parsed.access_token),
					expires_at: Date.now() + (parsed.expires_in ?? 3600) * 1000
				}
			}
			const filePath = opts.authFilePath ?? defaultAuthFilePath(process.env)
			await writePrivateJsonFile(filePath, authFile)
			return authFile
		}
	}
}

async function refreshChatGptToken(
	refreshToken: string,
	doFetch: typeof fetch
): Promise<{ access_token: string; refresh_token: string; id_token?: string; expires_at: number }> {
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
	return {
		access_token: parsed.access_token,
		refresh_token: parsed.refresh_token ?? refreshToken,
		id_token: parsed.id_token,
		expires_at: Date.now() + (parsed.expires_in ?? 3600) * 1000
	}
}

/** Resolves Codex authentication across OpenAI API keys and ChatGPT subscription OAuth. */
class CodexAuthProvider {
	readonly #config: CodexAuthConfig
	readonly #env: Readonly<Record<string, string | undefined>>
	readonly #fetchImpl: typeof fetch
	readonly #refreshFlight = new SingleFlight<CodexAuthFile>()

	constructor(config: CodexAuthConfig = {}) {
		this.#config = config
		this.#env = config.env ?? process.env
		this.#fetchImpl = config.fetchImpl ?? fetch
	}

	async resolve(): Promise<ResolvedCodexAuth> {
		const mode = this.#config.mode ?? "auto"
		const directKey = this.#config.apiKey ?? this.#env.OPENAI_API_KEY
		if (mode === "api-key" || (mode === "auto" && directKey !== undefined && directKey.length > 0)) {
			if (directKey === undefined || directKey.length === 0) {
				throw new Error("OPENAI_API_KEY is required for Codex api-key auth mode")
			}
			const baseUrl = (this.#config.baseUrl ?? this.#env.OPENAI_BASE_URL ?? OPENAI_API_BASE_URL).replace(
				/\/$/u,
				""
			)
			return { mode: "api-key", baseUrl, bearer: directKey }
		}

		const authFilePath = this.#config.authFilePath ?? defaultAuthFilePath(this.#env)
		const file = await this.#refreshFlight.run("codex-oauth", async () => {
			const loaded = await readJsonFile<CodexAuthFile>(authFilePath)
			if (loaded === undefined) {
				throw new Error(`No Codex auth found at ${authFilePath} and OPENAI_API_KEY is unset`)
			}
			const { tokens } = loaded
			if (tokens?.access_token === undefined) {
				return loaded
			}
			const expiresAt = tokens.expires_at ?? Number.POSITIVE_INFINITY
			if (expiresAt <= Date.now() + REFRESH_MARGIN_MS && tokens.refresh_token !== undefined) {
				const refreshed = await refreshChatGptToken(tokens.refresh_token, this.#fetchImpl)
				const updated: CodexAuthFile = {
					...loaded,
					tokens: {
						...tokens,
						access_token: refreshed.access_token,
						refresh_token: refreshed.refresh_token,
						id_token: refreshed.id_token ?? tokens.id_token,
						expires_at: refreshed.expires_at
					}
				}
				await writePrivateJsonFile(authFilePath, updated).catch(() => undefined)
				return updated
			}
			return loaded
		})

		if (file.tokens?.access_token !== undefined) {
			const baseUrl = (this.#config.baseUrl ?? CHATGPT_BASE_URL).replace(/\/$/u, "")
			return {
				mode: "chatgpt",
				baseUrl,
				bearer: file.tokens.access_token,
				accountId:
					file.tokens.account_id ?? extractAccountIdFromJwt(file.tokens.id_token ?? file.tokens.access_token)
			}
		}

		if (file.OPENAI_API_KEY !== undefined && file.OPENAI_API_KEY.length > 0) {
			const baseUrl = (this.#config.baseUrl ?? this.#env.OPENAI_BASE_URL ?? OPENAI_API_BASE_URL).replace(
				/\/$/u,
				""
			)
			return { mode: "api-key", baseUrl, bearer: file.OPENAI_API_KEY }
		}

		throw new Error("Codex auth.json contains neither ChatGPT OAuth tokens nor OPENAI_API_KEY")
	}
}

export { CodexAuthProvider, startChatGptLogin }
export type { CodexAuthConfig, CodexAuthFile, CodexAuthMode, ResolvedCodexAuth }
