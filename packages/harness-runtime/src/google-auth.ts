import { execFile } from "node:child_process"
import { createSign } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

import { readJsonFile, SingleFlight } from "#/oauth.ts"

function runExecFile(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(command, args, { timeout: timeoutMs }, (error, stdout) => {
			if (error !== null) {
				reject(new Error(error.message))
				return
			}
			resolve(stdout)
		})
	})
}

const TOKEN_URL = "https://oauth2.googleapis.com/token"
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform"
const REFRESH_MARGIN_MS = 5 * 60 * 1000

/** Resolved Google Cloud OAuth access token with optional billing/quota project. */
interface GoogleAccessToken {
	accessToken: string
	expiresAtMs: number
	quotaProjectId?: string
	projectId?: string
}

interface AuthorizedUserCredentials {
	type: "authorized_user"
	client_id: string
	client_secret: string
	refresh_token: string
	quota_project_id?: string
}

interface ServiceAccountCredentials {
	type: "service_account"
	client_email: string
	private_key: string
	token_uri?: string
	project_id?: string
}

type AdcCredentials = AuthorizedUserCredentials | ServiceAccountCredentials

interface GoogleAuthOptions {
	env?: Readonly<Record<string, string | undefined>>
	fetchImpl?: typeof fetch
}

function defaultAdcPath(env: Readonly<Record<string, string | undefined>>): string {
	const configDir = env.CLOUDSDK_CONFIG
	if (configDir !== undefined && configDir.length > 0) {
		return join(configDir, "application_default_credentials.json")
	}
	return join(homedir(), ".config", "gcloud", "application_default_credentials.json")
}

function createServiceAccountJwt(creds: ServiceAccountCredentials, tokenUri: string): string {
	const nowSec = Math.floor(Date.now() / 1000)
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
	const payload = Buffer.from(
		JSON.stringify({
			iss: creds.client_email,
			scope: CLOUD_PLATFORM_SCOPE,
			aud: tokenUri,
			iat: nowSec,
			exp: nowSec + 3600
		})
	).toString("base64url")
	const signingInput = `${header}.${payload}`
	const signature = createSign("RSA-SHA256").update(signingInput).sign(creds.private_key, "base64url")
	return `${signingInput}.${signature}`
}

async function exchangeAuthorizedUser(
	creds: AuthorizedUserCredentials,
	doFetch: typeof fetch
): Promise<GoogleAccessToken> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: creds.client_id,
		client_secret: creds.client_secret,
		refresh_token: creds.refresh_token
	})
	const response = await doFetch(TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString()
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`Google ADC refresh failed (${response.status}): ${detail}`)
	}
	const parsed = (await response.json()) as { access_token: string; expires_in?: number }
	return {
		accessToken: parsed.access_token,
		expiresAtMs: Date.now() + (parsed.expires_in ?? 3600) * 1000,
		quotaProjectId: creds.quota_project_id
	}
}

async function exchangeServiceAccount(
	creds: ServiceAccountCredentials,
	doFetch: typeof fetch
): Promise<GoogleAccessToken> {
	const tokenUri = creds.token_uri ?? TOKEN_URL
	const assertion = createServiceAccountJwt(creds, tokenUri)
	const body = new URLSearchParams({
		grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
		assertion
	})
	const response = await doFetch(tokenUri, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: body.toString()
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(`Google service account token exchange failed (${response.status}): ${detail}`)
	}
	const parsed = (await response.json()) as { access_token: string; expires_in?: number }
	return {
		accessToken: parsed.access_token,
		expiresAtMs: Date.now() + (parsed.expires_in ?? 3600) * 1000,
		projectId: creds.project_id
	}
}

async function fetchMetadataToken(
	env: Readonly<Record<string, string | undefined>>,
	doFetch: typeof fetch
): Promise<GoogleAccessToken | undefined> {
	if (env.NO_GCE_CHECK === "true") {
		return undefined
	}
	const host = env.GCE_METADATA_HOST ?? "169.254.169.254"
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), 3000)
	try {
		const response = await doFetch(`http://${host}/computeMetadata/v1/instance/service-accounts/default/token`, {
			headers: { "Metadata-Flavor": "Google" },
			signal: controller.signal
		})
		if (!response.ok) {
			return undefined
		}
		const parsed = (await response.json()) as { access_token: string; expires_in?: number }
		return {
			accessToken: parsed.access_token,
			expiresAtMs: Date.now() + (parsed.expires_in ?? 3600) * 1000
		}
	} catch {
		return undefined
	} finally {
		clearTimeout(timer)
	}
}

async function tryGcloudPrintAccessToken(): Promise<GoogleAccessToken | undefined> {
	try {
		const stdout = await runExecFile("gcloud", ["auth", "print-access-token"], 10_000)
		const token = stdout.trim()
		if (token.length === 0) {
			return undefined
		}
		return { accessToken: token, expiresAtMs: Date.now() + 45 * 60 * 1000 }
	} catch {
		return undefined
	}
}

/** Shared Google Application Default Credentials provider with caching and single-flight refresh. */
class GoogleAdcProvider {
	readonly #env: Readonly<Record<string, string | undefined>>
	readonly #fetchImpl: typeof fetch
	readonly #flight = new SingleFlight<GoogleAccessToken>()
	#cached?: GoogleAccessToken

	constructor(options: GoogleAuthOptions = {}) {
		this.#env = options.env ?? process.env
		this.#fetchImpl = options.fetchImpl ?? fetch
	}

	getToken(forceRefresh = false): Promise<GoogleAccessToken> {
		if (!forceRefresh && this.#cached !== undefined && this.#cached.expiresAtMs - REFRESH_MARGIN_MS > Date.now()) {
			return Promise.resolve(this.#cached)
		}
		return this.#flight.run("adc", async () => {
			const token = await this.#resolveFreshToken()
			this.#cached = token
			return token
		})
	}

	async #resolveFreshToken(): Promise<GoogleAccessToken> {
		const directToken = this.#env.GOOGLE_OAUTH_ACCESS_TOKEN
		if (directToken !== undefined && directToken.length > 0) {
			return {
				accessToken: directToken,
				expiresAtMs: Date.now() + 60 * 60 * 1000,
				quotaProjectId: this.#env.GOOGLE_CLOUD_QUOTA_PROJECT
			}
		}

		const envCredPath = this.#env.GOOGLE_APPLICATION_CREDENTIALS
		const credPath = envCredPath !== undefined && envCredPath.length > 0 ? envCredPath : defaultAdcPath(this.#env)
		const creds = await readJsonFile<AdcCredentials>(credPath)
		if (creds !== undefined) {
			if (creds.type === "authorized_user") {
				return exchangeAuthorizedUser(creds, this.#fetchImpl)
			}
			return exchangeServiceAccount(creds, this.#fetchImpl)
		}

		const metadataToken = await fetchMetadataToken(this.#env, this.#fetchImpl)
		if (metadataToken !== undefined) {
			return metadataToken
		}

		const gcloudToken = await tryGcloudPrintAccessToken()
		if (gcloudToken !== undefined) {
			return gcloudToken
		}

		throw new Error(
			"No Google Application Default Credentials found. Run `gcloud auth application-default login` or set GOOGLE_APPLICATION_CREDENTIALS."
		)
	}
}

export { GoogleAdcProvider }
export type { GoogleAccessToken, GoogleAuthOptions }
