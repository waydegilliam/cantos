import { homedir } from "node:os"
import { join } from "node:path"

import {
	generatePkce,
	GoogleAdcProvider,
	readJsonFile,
	SingleFlight,
	writePrivateJsonFile
} from "@cantos/harness-runtime"

const USER_AGENT_GATEWAY =
	"antigravity/cli/1.5.13 (aidev_client; os_type=linux; arch=amd64; cl=1025641825; auth_method=gateway)"
const USER_AGENT_API_KEY =
	"antigravity/cli/1.5.13 (aidev_client; os_type=linux; arch=amd64; cl=1025641825; auth_method=api_key)"
const USER_AGENT_VERTEX =
	"antigravity/cli/1.5.13 (aidev_client; os_type=linux; arch=amd64; cl=1025641825; auth_method=vertex_ai)"
const USER_AGENT_VERTEX_EXPRESS =
	"antigravity/cli/1.5.13 (aidev_client; os_type=linux; arch=amd64; cl=1025641825; auth_method=vertex_express)"
const USER_AGENT_SUBSCRIPTION =
	"antigravity/cli/1.5.13 (aidev_client; os_type=linux; arch=amd64; cl=1025641825; auth_method=consumer)"
const GATEWAY_TIER = "CiphbnRpZ3Jhdml0eS5jbGlfZ2F0ZXdheS5lbnZfcHJvZC50aWVyX3BhaWQ="

const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com"
const VERTEX_GLOBAL_BASE_URL = "https://aiplatform.googleapis.com"
const SUBSCRIPTION_BASE_URL = "https://daily-cloudcode-pa.googleapis.com"
const GOOGLE_OAUTH_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"
const AGY_OAUTH_REDIRECT_URI = "https://antigravity.google/oauth-callback"
const AGY_OAUTH_SCOPES = [
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
	"https://www.googleapis.com/auth/aicode",
	"openid"
]
const REFRESH_MARGIN_MS = 5 * 60 * 1000

type AntigravityAuthMethod = "auto" | "gateway" | "api-key" | "vertex" | "vertex-express" | "antigravity"

/** Resolved Antigravity route, URL, headers, and wire flags. */
interface ResolvedAntigravityEndpoint {
	method: "gateway" | "api-key" | "vertex" | "vertex-express" | "antigravity"
	url: string
	headers: Record<string, string>
	includeLabels: boolean
	wrapV1Internal: boolean
	managedProject?: string
}

interface AntigravitySubscriptionFile {
	access_token: string
	refresh_token?: string
	expires_at: number
	client_id?: string
	client_secret?: string
	managed_project?: string
}

interface AntigravityAuthConfig {
	method?: AntigravityAuthMethod
	apiKey?: string
	geminiBaseUrl?: string
	gatewayUrl?: string
	gatewayApiKey?: string
	vertexProject?: string
	vertexLocation?: string
	vertexBaseUrl?: string
	subscriptionPath?: string
	oauthClientId?: string
	oauthClientSecret?: string
	env?: Readonly<Record<string, string | undefined>>
	fetchImpl?: typeof fetch
}

function defaultSubscriptionPath(): string {
	return join(homedir(), ".cantos", "antigravity-subscription.json")
}

/** Builds an Antigravity OAuth PKCE authorization URL. */
function startAntigravitySubscriptionLogin(clientId: string): {
	authorizeUrl: string
	verifier: string
	state: string
} {
	const pkce = generatePkce()
	const url = new URL(GOOGLE_OAUTH_AUTHORIZE_URL)
	url.searchParams.set("client_id", clientId)
	url.searchParams.set("redirect_uri", AGY_OAUTH_REDIRECT_URI)
	url.searchParams.set("response_type", "code")
	url.searchParams.set("scope", AGY_OAUTH_SCOPES.join(" "))
	url.searchParams.set("code_challenge", pkce.challenge)
	url.searchParams.set("code_challenge_method", "S256")
	url.searchParams.set("state", pkce.state)
	url.searchParams.set("access_type", "offline")
	url.searchParams.set("prompt", "consent")
	return { authorizeUrl: url.toString(), verifier: pkce.verifier, state: pkce.state }
}

/** Exchanges an Antigravity OAuth authorization code and saves credentials atomically. */
async function completeAntigravitySubscriptionLogin(opts: {
	code: string
	verifier: string
	clientId: string
	clientSecret?: string
	subscriptionPath?: string
	fetchImpl?: typeof fetch
}): Promise<AntigravitySubscriptionFile> {
	const doFetch = opts.fetchImpl ?? fetch
	const params = new URLSearchParams({
		grant_type: "authorization_code",
		code: opts.code,
		client_id: opts.clientId,
		redirect_uri: AGY_OAUTH_REDIRECT_URI,
		code_verifier: opts.verifier
	})
	if (opts.clientSecret !== undefined) {
		params.set("client_secret", opts.clientSecret)
	}
	const response = await doFetch(GOOGLE_OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: params.toString()
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`Antigravity OAuth exchange failed (${response.status}): ${detail}`)
	}
	const parsed = (await response.json()) as {
		access_token: string
		refresh_token?: string
		expires_in?: number
	}
	const record: AntigravitySubscriptionFile = {
		access_token: parsed.access_token,
		refresh_token: parsed.refresh_token,
		expires_at: Date.now() + (parsed.expires_in ?? 3600) * 1000,
		client_id: opts.clientId,
		client_secret: opts.clientSecret
	}
	await writePrivateJsonFile(opts.subscriptionPath ?? defaultSubscriptionPath(), record)
	return record
}

/** Resolves Antigravity auth/endpoint across Gateway, Gemini API key, Vertex AI ADC, and Antigravity subscription. */
class AntigravityAuthProvider {
	readonly #config: AntigravityAuthConfig
	readonly #env: Readonly<Record<string, string | undefined>>
	readonly #fetchImpl: typeof fetch
	readonly #googleAdc: GoogleAdcProvider
	readonly #refreshFlight = new SingleFlight<AntigravitySubscriptionFile>()

	constructor(config: AntigravityAuthConfig = {}) {
		this.#config = config
		this.#env = config.env ?? process.env
		this.#fetchImpl = config.fetchImpl ?? fetch
		this.#googleAdc = new GoogleAdcProvider({ env: this.#env, fetchImpl: this.#fetchImpl })
	}

	async resolve(model: string): Promise<ResolvedAntigravityEndpoint> {
		const method = await this.#detectMethod()
		if (method === "gateway") {
			return this.#resolveGateway(model)
		}
		if (method === "api-key") {
			return this.#resolveApiKey(model)
		}
		if (method === "vertex-express") {
			return this.#resolveVertexExpress(model)
		}
		if (method === "antigravity") {
			return this.#resolveSubscription()
		}
		return this.#resolveVertex(model)
	}

	async #detectMethod(): Promise<"gateway" | "api-key" | "vertex" | "vertex-express" | "antigravity"> {
		if (this.#config.method !== undefined && this.#config.method !== "auto") {
			return this.#config.method
		}
		if ((this.#config.gatewayUrl ?? this.#env.AGY_LLM_GATEWAY_URL) !== undefined) {
			return "gateway"
		}
		if (this.#env.GOOGLE_GENAI_USE_VERTEXAI === "true" || this.#config.vertexProject !== undefined) {
			const hasProject = (this.#config.vertexProject ?? this.#env.GOOGLE_CLOUD_PROJECT) !== undefined
			const hasKey = (this.#config.apiKey ?? this.#env.GOOGLE_API_KEY) !== undefined
			return !hasProject && hasKey ? "vertex-express" : "vertex"
		}
		const apiKey = this.#config.apiKey ?? this.#env.GEMINI_API_KEY ?? this.#env.GOOGLE_API_KEY
		if (apiKey !== undefined && apiKey.length > 0) {
			return "api-key"
		}
		const sub = await readJsonFile<AntigravitySubscriptionFile>(
			this.#config.subscriptionPath ?? defaultSubscriptionPath()
		)
		if (sub !== undefined) {
			return "antigravity"
		}
		return "vertex"
	}

	#resolveGateway(model: string): ResolvedAntigravityEndpoint {
		const baseUrl = (this.#config.gatewayUrl ?? this.#env.AGY_LLM_GATEWAY_URL ?? "").replace(/\/$/u, "")
		const key = this.#config.gatewayApiKey ?? this.#env.AGY_LLM_GATEWAY_API_KEY ?? ""
		if (baseUrl.length === 0) {
			throw new Error("AGY_LLM_GATEWAY_URL is required for gateway auth mode")
		}
		const headers: Record<string, string> = {
			"user-agent": USER_AGENT_GATEWAY,
			"x-goog-api-client": "antigravity-cli/1.5.13",
			"x-antigravity-tier": GATEWAY_TIER
		}
		if (key.length > 0) {
			headers.authorization = `Bearer ${key}`
		}
		return {
			method: "gateway",
			url: `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
			headers,
			includeLabels: true,
			wrapV1Internal: false
		}
	}

	#resolveApiKey(model: string): ResolvedAntigravityEndpoint {
		const apiKey = this.#config.apiKey ?? this.#env.GEMINI_API_KEY ?? this.#env.GOOGLE_API_KEY ?? ""
		if (apiKey.length === 0) {
			throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required for api-key auth mode")
		}
		const baseUrl = (this.#config.geminiBaseUrl ?? this.#env.GEMINI_BASE_URL ?? GEMINI_DEFAULT_BASE_URL).replace(
			/\/$/u,
			""
		)
		return {
			method: "api-key",
			url: `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
			headers: {
				"x-goog-api-key": apiKey,
				"user-agent": USER_AGENT_API_KEY
			},
			includeLabels: false,
			wrapV1Internal: false
		}
	}

	#resolveVertexExpress(model: string): ResolvedAntigravityEndpoint {
		const apiKey = this.#config.apiKey ?? this.#env.GOOGLE_API_KEY ?? ""
		if (apiKey.length === 0) {
			throw new Error("GOOGLE_API_KEY is required for vertex-express auth mode")
		}
		const baseUrl = (
			this.#config.vertexBaseUrl ??
			this.#env.GOOGLE_VERTEX_BASE_URL ??
			VERTEX_GLOBAL_BASE_URL
		).replace(/\/$/u, "")
		return {
			method: "vertex-express",
			url: `${baseUrl}/v1/publishers/google/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
			headers: {
				"x-goog-api-key": apiKey,
				"user-agent": USER_AGENT_VERTEX_EXPRESS
			},
			includeLabels: false,
			wrapV1Internal: false
		}
	}

	async #resolveVertex(model: string): Promise<ResolvedAntigravityEndpoint> {
		if (model.toLowerCase().startsWith("claude")) {
			throw new Error(
				`${model} on Vertex AI is served by Anthropic's Model Garden (streamRawPredict); use @cantos/harness-claude with vertex mode instead.`
			)
		}
		const token = await this.#googleAdc.getToken()
		const project =
			this.#config.vertexProject ?? this.#env.GOOGLE_CLOUD_PROJECT ?? token.projectId ?? token.quotaProjectId
		if (project === undefined || project.length === 0) {
			throw new Error("GOOGLE_CLOUD_PROJECT is required for Vertex AI auth mode")
		}
		const location = this.#config.vertexLocation ?? this.#env.GOOGLE_CLOUD_LOCATION ?? "global"
		const baseUrl = (
			this.#config.vertexBaseUrl ??
			this.#env.GOOGLE_VERTEX_BASE_URL ??
			(location === "global" ? VERTEX_GLOBAL_BASE_URL : `https://${location}-aiplatform.googleapis.com`)
		).replace(/\/$/u, "")
		const headers: Record<string, string> = {
			authorization: `Bearer ${token.accessToken}`,
			"user-agent": USER_AGENT_VERTEX
		}
		if (token.quotaProjectId !== undefined) {
			headers["x-goog-user-project"] = token.quotaProjectId
		}
		return {
			method: "vertex",
			url: `${baseUrl}/v1/projects/${project}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
			headers,
			includeLabels: false,
			wrapV1Internal: false
		}
	}

	async #resolveSubscription(): Promise<ResolvedAntigravityEndpoint> {
		const path = this.#config.subscriptionPath ?? defaultSubscriptionPath()
		const creds = await this.#refreshFlight.run("agy-sub", async () => {
			const loaded = await readJsonFile<AntigravitySubscriptionFile>(path)
			if (loaded === undefined) {
				throw new Error(`No Antigravity subscription login found at ${path}`)
			}
			if (loaded.expires_at <= Date.now() + REFRESH_MARGIN_MS && loaded.refresh_token !== undefined) {
				const params = new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: loaded.refresh_token,
					client_id: loaded.client_id ?? this.#config.oauthClientId ?? ""
				})
				if (loaded.client_secret !== undefined || this.#config.oauthClientSecret !== undefined) {
					params.set("client_secret", loaded.client_secret ?? this.#config.oauthClientSecret ?? "")
				}
				const response = await this.#fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: params.toString()
				})
				if (!response.ok) {
					const detail = await response.text().catch(() => "")
					throw new Error(`Antigravity subscription refresh failed (${response.status}): ${detail}`)
				}
				const refreshed = (await response.json()) as {
					access_token: string
					refresh_token?: string
					expires_in?: number
				}
				const updated: AntigravitySubscriptionFile = {
					...loaded,
					access_token: refreshed.access_token,
					refresh_token: refreshed.refresh_token ?? loaded.refresh_token,
					expires_at: Date.now() + (refreshed.expires_in ?? 3600) * 1000
				}
				await writePrivateJsonFile(path, updated).catch(() => undefined)
				return updated
			}
			return loaded
		})

		return {
			method: "antigravity",
			url: `${SUBSCRIPTION_BASE_URL}/v1internal:streamGenerateContent?alt=sse`,
			headers: {
				authorization: `Bearer ${creds.access_token}`,
				"user-agent": USER_AGENT_SUBSCRIPTION
			},
			includeLabels: false,
			wrapV1Internal: true,
			managedProject: creds.managed_project
		}
	}
}

export {
	AntigravityAuthProvider,
	completeAntigravitySubscriptionLogin,
	startAntigravitySubscriptionLogin,
	USER_AGENT_API_KEY,
	USER_AGENT_GATEWAY,
	USER_AGENT_SUBSCRIPTION,
	USER_AGENT_VERTEX
}
export type { AntigravityAuthConfig, AntigravityAuthMethod, AntigravitySubscriptionFile, ResolvedAntigravityEndpoint }
