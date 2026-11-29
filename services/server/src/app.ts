import { createNodeWebSocket } from "@hono/node-ws"
import { Hono } from "hono"

import type { LiveEventBus } from "@cantos/core"

import type { ServerEnv } from "./auth/context.ts"
import { createAuthMiddleware } from "./auth/middleware.ts"
import type { CantosStore } from "./database/store.ts"
import { registerSpaceRoutes } from "./entity/space/routes.ts"
import { registerThreadRoutes } from "./entity/thread/routes.ts"
import type { TurnScheduler } from "./workflows/scheduler.ts"

interface CreateServerAppDeps {
	store: CantosStore
	bus: LiveEventBus
	scheduler: TurnScheduler
	devAuth: boolean
}

/** Builds the Hono HTTP and WebSocket application with auth middleware and entity routes. */
function createServerApp(deps: CreateServerAppDeps) {
	const app = new Hono<ServerEnv>()
	const nodeWs = createNodeWebSocket({ app })

	app.get("/health", (ctx) => ctx.json({ ok: true, service: "cantos-server" }))
	app.use("/api/*", createAuthMiddleware({ store: deps.store, devAuth: deps.devAuth }))

	registerSpaceRoutes(app, deps.store)
	registerThreadRoutes(app, nodeWs, deps)

	return {
		app,
		injectWebSocket: (server: Parameters<typeof nodeWs.injectWebSocket>[0]) => {
			nodeWs.injectWebSocket(server)
		}
	}
}

export { createServerApp }
export type { CreateServerAppDeps }
