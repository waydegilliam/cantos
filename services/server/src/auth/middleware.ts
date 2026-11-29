import type { MiddlewareHandler } from "hono"
import { createHash } from "node:crypto"

import type { CantosStore } from "#/database/store.ts"

import { DEV_AUTH_CONTEXT, type AuthContext, type ServerEnv } from "./context.ts"

/** Hashes a raw Bearer API token with SHA-256 for storage and lookup. */
function hashToken(rawToken: string): string {
	return createHash("sha256").update(rawToken).digest("hex")
}

async function resolveRequestAuth(
	authHeader: string | undefined,
	options: { store: CantosStore; devAuth: boolean }
): Promise<{ auth?: AuthContext; error?: string }> {
	if (authHeader !== undefined && authHeader.startsWith("Bearer ")) {
		const token = authHeader.slice("Bearer ".length).trim()
		const resolved = token.length > 0 ? await options.store.resolveApiToken(hashToken(token)) : undefined
		return resolved === undefined ? { error: "Invalid API token" } : { auth: resolved }
	}
	if (!options.devAuth) {
		return { error: "Authentication required" }
	}
	const devAuth = await options.store.resolveDevAuth()
	return { auth: devAuth ?? DEV_AUTH_CONTEXT }
}

/** Hono middleware resolving Bearer API tokens or falling back to local dev auth when enabled. */
function createAuthMiddleware(options: { store: CantosStore; devAuth: boolean }): MiddlewareHandler<ServerEnv> {
	return async (ctx, next) => {
		const result = await resolveRequestAuth(ctx.req.header("authorization"), options)
		if (result.auth === undefined) {
			return ctx.json({ error: result.error ?? "Authentication required" }, 401)
		}
		ctx.set("auth", result.auth)
		return next()
	}
}

export { createAuthMiddleware, hashToken }
