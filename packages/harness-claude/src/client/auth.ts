import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

import {
	generatePkce,
	GoogleAdcProvider,
	readJsonFile,
	SingleFlight,
	writePrivateJsonFile
} from "@cantos/harness-runtime"

import type { SubscriptionIdentity } from "#/client/subscription-wire.ts"

function runSecurityCli(args: readonly string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("security", args, { timeout: timeoutMs }, (error, stdout) => {
			if (error !== null) {
				reject(new Error(error.message))
				return
			}
			resolve(stdout)
		})
	})
}

const KEYCHAIN_SERVICE = "Claude Code-credentials"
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

type ClaudeAuthMode = "auto" | "api-key" | "subscription" | "vertex"

/** Resolved Claude request authentication and target endpoint. */
interface ResolvedClaudeAuth {
	mode: "api-key" | "subscription" | "vertex"
	endpoint: string
	headers: Record<string, string>
	identity?: SubscriptionIdentity
}

interface ClaudeCodeOauthBlob {
	claudeAiOauth?: {
		accessToken?: string
		refreshToken?: string
		expiresAt?: number
		accountUuid?: string
	}
	[key: string]: unknown
}

interface ClaudeAuthConfig {
	mode?: ClaudeAuthMode
	apiKey?: string
	baseUrl?: string
	credentialsPath?: string
	subscriptionIdentity?: SubscriptionIdentity
	vertexProject?: string
	vertexRegion?: string
	vertexBaseUrl?: string
	env?: Readonly<Record<string, string | undefined>>
	fetchImpl?: typeof fetch
}

function firstNonEmpty(first: string | undefined, second: string | undefined): string | undefined {
	if (first !== undefined && first.length > 0) {
		return first
	}
	if (second !== undefined && second.length > 0) {
		return second
	}
	return undefined
}

function keychainServiceName(env: Readonly<Record<string, string | undefined>>): string {
	const scoped = firstNonEmpty(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR)
	if (scoped !== undefined) {
		const normalized = scoped.normalize("NFC")
		const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8)
		return `${KEYCHAIN_SERVICE}-${digest}`
	}
	return KEYCHAIN_SERVICE
}

function defaultCredentialsFile(env: Readonly<Record<string, string | undefined>>): string {
	const dir = firstNonEmpty(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, env.CLAUDE_CONFIG_DIR) ?? join(homedir(), ".claude")
	return join(dir, ".credentials.json")
}

async function readKeychainCredentials(
	env: Readonly<Record<string, string | undefined>>
): Promise<ClaudeCodeOauthBlob | undefined> {
	if (process.platform !== "darwin") {
		return undefined
	}
	const service = keychainServiceName(env)
	const user = env.USER
	const args = ["find-generic-password"]
	if (user !== undefined && user.length > 0) {
		args.push("-a", user)
	}
	args.push("-w", "-s", service)
	try {
		const stdout = await runSecurityCli(args, 5000)
		return JSON.parse(stdout.trim()) as ClaudeCodeOauthBlob
	} catch {
		return undefined
	}
}

async function refreshOauthToken(
	refreshToken: string,
	doFetch: typeof fetch
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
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
	const parsed = (await response.json()) as {
		access_token: string
		refresh_token?: string
		expires_in?: number
	}
	return {
		accessToken: parsed.access_token,
		refreshToken: parsed.refresh_token ?? refreshToken,
		expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000
	}
}

/** Starts a standalone Claude subscription OAuth PKCE login URL. */
function startClaudeSubscriptionLogin(): { authorizeUrl: string; verifier: string; state: string } {
	const pkce = generatePkce()
	const url = new URL(OAUTH_AUTHORIZE_URL)
	url.searchParams.set("code", "true")
	url.searchParams.set("client_id", OAUTH_CLIENT_ID)
	url.searchParams.set("response_type", "code")
	url.searchParams.set("redirect_uri", OAUTH_MANUAL_REDIRECT_URI)
	url.searchParams.set("scope", OAUTH_SCOPES.join(" "))
	url.searchParams.set("code_challenge", pkce.challenge)
	url.searchParams.set("code_challenge_method", "S256")
	url.searchParams.set("state", pkce.state)
	return { authorizeUrl: url.toString(), verifier: pkce.verifier, state: pkce.state }
}

/** Exchanges an authorization code from Claude's OAuth callback and persists credentials. */
async function completeClaudeSubscriptionLogin(opts: {
	code: string
	verifier: string
	state: string
	credentialsPath?: string
	fetchImpl?: typeof fetch
}): Promise<ClaudeCodeOauthBlob> {
	const doFetch = opts.fetchImpl ?? fetch
	const response = await doFetch(OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			grant_type: "authorization_code",
			code: opts.code,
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
	const parsed = (await response.json()) as {
		access_token: string
		refresh_token?: string
		expires_in?: number
	}
	const blob: ClaudeCodeOauthBlob = {
		claudeAiOauth: {
			accessToken: parsed.access_token,
			refreshToken: parsed.refresh_token,
			expiresAt: Date.now() + (parsed.expires_in ?? 3600) * 1000
		}
	}
	if (opts.credentialsPath !== undefined) {
		await writePrivateJsonFile(opts.credentialsPath, blob)
	}
	return blob
}

/** Resolves Claude authentication across API key, Claude Code OAuth subscription, and Vertex AI. */
class ClaudeAuthProvider {
	readonly #config: ClaudeAuthConfig
	readonly #env: Readonly<Record<string, string | undefined>>
	readonly #fetchImpl: typeof fetch
	readonly #googleAdc: GoogleAdcProvider
	readonly #refreshFlight = new SingleFlight<ClaudeCodeOauthBlob>()

	constructor(config: ClaudeAuthConfig = {}) {
		this.#config = config
		this.#env = config.env ?? process.env
		this.#fetchImpl = config.fetchImpl ?? fetch
		this.#googleAdc = new GoogleAdcProvider({ env: this.#env, fetchImpl: this.#fetchImpl })
	}

	resolve(model: string): Promise<ResolvedClaudeAuth> {
		const mode = this.#detectMode()
		if (mode === "vertex") {
			return this.#resolveVertex(model)
		}
		if (mode === "subscription") {
			return this.#resolveSubscription()
		}
		return Promise.resolve(this.#resolveApiKey())
	}

	#detectMode(): "api-key" | "subscription" | "vertex" {
		if (this.#config.mode !== undefined && this.#config.mode !== "auto") {
			return this.#config.mode
		}
		if (this.#env.CLAUDE_CODE_USE_VERTEX === "1" || this.#config.vertexProject !== undefined) {
			return "vertex"
		}
		const apiKey = this.#config.apiKey ?? this.#env.ANTHROPIC_API_KEY
		if (apiKey !== undefined && apiKey.length > 0) {
			return "api-key"
		}
		return "subscription"
	}

	#resolveApiKey(): ResolvedClaudeAuth {
		const apiKey = this.#config.apiKey ?? this.#env.ANTHROPIC_API_KEY
		if (apiKey === undefined || apiKey.length === 0) {
			throw new Error("ANTHROPIC_API_KEY is required for Claude api-key auth mode")
		}
		const baseUrl = (this.#config.baseUrl ?? this.#env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(
			/\/$/u,
			""
		)
		return {
			mode: "api-key",
			endpoint: `${baseUrl}/v1/messages`,
			headers: {
				"x-api-key": apiKey,
				"anthropic-version": "2023-06-01"
			}
		}
	}

	async #resolveVertex(model: string): Promise<ResolvedClaudeAuth> {
		const project =
			this.#config.vertexProject ?? this.#env.ANTHROPIC_VERTEX_PROJECT_ID ?? this.#env.GOOGLE_CLOUD_PROJECT
		if (project === undefined || project.length === 0) {
			throw new Error("ANTHROPIC_VERTEX_PROJECT_ID or GOOGLE_CLOUD_PROJECT is required for Claude on Vertex AI")
		}
		const region =
			this.#config.vertexRegion ?? this.#env.CLOUD_ML_REGION ?? this.#env.GOOGLE_CLOUD_LOCATION ?? "global"
		const baseUrl = (
			this.#config.vertexBaseUrl ??
			this.#env.ANTHROPIC_VERTEX_BASE_URL ??
			(region === "global" ? "https://aiplatform.googleapis.com" : `https://${region}-aiplatform.googleapis.com`)
		).replace(/\/$/u, "")
		const token = await this.#googleAdc.getToken()
		const headers: Record<string, string> = {
			authorization: `Bearer ${token.accessToken}`
		}
		if (token.quotaProjectId !== undefined) {
			headers["x-goog-user-project"] = token.quotaProjectId
		}
		return {
			mode: "vertex",
			endpoint: `${baseUrl}/v1/projects/${project}/locations/${region}/publishers/anthropic/models/${encodeURIComponent(model)}:streamRawPredict`,
			headers
		}
	}

	async #resolveSubscription(): Promise<ResolvedClaudeAuth> {
		const filePath = this.#config.credentialsPath ?? defaultCredentialsFile(this.#env)
		const blob = await this.#refreshFlight.run("claude-oauth", async () => {
			let current =
				(await readKeychainCredentials(this.#env)) ?? (await readJsonFile<ClaudeCodeOauthBlob>(filePath))
			const oauth = current?.claudeAiOauth
			if (oauth?.accessToken === undefined) {
				throw new Error(
					"No Claude Code OAuth credentials found in macOS Keychain or ~/.claude/.credentials.json"
				)
			}
			const expiresAt = oauth.expiresAt ?? 0
			if (expiresAt <= Date.now() + REFRESH_MARGIN_MS && oauth.refreshToken !== undefined) {
				const refreshed = await refreshOauthToken(oauth.refreshToken, this.#fetchImpl)
				current = {
					...current,
					claudeAiOauth: {
						...oauth,
						accessToken: refreshed.accessToken,
						refreshToken: refreshed.refreshToken,
						expiresAt: refreshed.expiresAt
					}
				}
				await writePrivateJsonFile(filePath, current).catch(() => undefined)
			}
			return current as ClaudeCodeOauthBlob
		})

		const accessToken = blob.claudeAiOauth?.accessToken
		if (accessToken === undefined) {
			throw new Error("Claude Code OAuth credentials missing accessToken")
		}
		const baseUrl = (this.#config.baseUrl ?? this.#env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(
			/\/$/u,
			""
		)
		return {
			mode: "subscription",
			endpoint: `${baseUrl}/v1/messages?beta=true`,
			headers: {
				authorization: `Bearer ${accessToken}`,
				"anthropic-version": "2023-06-01",
				"anthropic-beta": "oauth-2025-04-20",
				"x-app": "cli"
			},
			identity: {
				accountUuid: blob.claudeAiOauth?.accountUuid,
				...this.#config.subscriptionIdentity
			}
		}
	}
}

export { ClaudeAuthProvider, completeClaudeSubscriptionLogin, startClaudeSubscriptionLogin }
export type { ClaudeAuthConfig, ClaudeAuthMode, ClaudeCodeOauthBlob, ResolvedClaudeAuth }
