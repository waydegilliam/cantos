import type { CantosStore } from "#/database/store.ts"
import { createAccountsRoutes } from "#/routes/accounts.ts"
import { createConversationsRoutes } from "#/routes/conversations.ts"
import { createResponsesRoutes } from "#/routes/responses.ts"
import { Hono } from "hono"

import type { HarnessAdapter, ProviderKind, VirtualToolEnvironment } from "@cantos/core"

interface ServerAppDeps {
	store: CantosStore
	adapters: Readonly<Record<ProviderKind, HarnessAdapter>>
	getVirtualEnv: (conversationId: string) => VirtualToolEnvironment
	fetchImpl?: typeof fetch
}

/** Creates the singleplayer Cantos HTTP + SSE Hono application. */
function createServerApp(deps: ServerAppDeps): Hono {
	const app = new Hono()

	app.get("/health", (ctx) => ctx.json({ ok: true }))
	app.route("/api/accounts", createAccountsRoutes(deps.store, deps.fetchImpl))
	app.route("/v1/conversations", createConversationsRoutes(deps.store))
	app.route(
		"/v1/responses",
		createResponsesRoutes({
			store: deps.store,
			adapters: deps.adapters,
			getVirtualEnv: deps.getVirtualEnv
		})
	)

	return app
}

export { createServerApp }
export type { ServerAppDeps }
