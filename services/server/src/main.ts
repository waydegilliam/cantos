import { serve } from "@hono/node-server"

import type { VirtualToolEnvironment } from "@cantos/core"
import { createAntigravityHarnessAdapter } from "@cantos/harness-antigravity"
import { createClaudeHarnessAdapter } from "@cantos/harness-claude"
import { createCodexHarnessAdapter } from "@cantos/harness-codex"

import { PiHarnessAdapter } from "./adapters/pi/adapter.ts"
import { AdapterRegistry } from "./adapters/registry.ts"
import { createServerApp } from "./app.ts"
import { RedisLiveEventBus } from "./bus/redis-bus.ts"
import { createDatabaseEngine } from "./database/engine.ts"
import { bootstrapDatabase } from "./database/migrations.ts"
import { PostgresStore } from "./database/postgres-store.ts"
import { JustBashVirtualEnvironment } from "./runtime/virtual-env.ts"
import { loadSettings } from "./settings.ts"
import { createAbsurdTurnScheduler } from "./workflows/scheduler.ts"

const settings = loadSettings()
const engine = createDatabaseEngine(settings.databaseUrl)

await bootstrapDatabase({
	pool: engine.pool,
	db: engine.db,
	absurdQueue: settings.absurdQueue,
	seedDevData: settings.devAuth
})

const store = new PostgresStore(engine.db)
const bus = new RedisLiveEventBus(settings.redisUrl)
const adapters = new AdapterRegistry([
	createClaudeHarnessAdapter(),
	createCodexHarnessAdapter(),
	createAntigravityHarnessAdapter(),
	new PiHarnessAdapter()
])
const virtualEnvs = new Map<string, VirtualToolEnvironment>()

function getVirtualEnv(threadPublicId: string): VirtualToolEnvironment {
	let env = virtualEnvs.get(threadPublicId)
	if (env === undefined) {
		env = new JustBashVirtualEnvironment()
		virtualEnvs.set(threadPublicId, env)
	}
	return env
}

const scheduler = await createAbsurdTurnScheduler({
	pool: engine.pool,
	queueName: settings.absurdQueue,
	deps: { store, bus, adapters, getVirtualEnv }
})

const { app, injectWebSocket } = createServerApp({
	store,
	bus,
	scheduler,
	devAuth: settings.devAuth
})

const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port }, (info) => {
	console.log(`cantos-server listening on http://${info.address}:${info.port}`)
})

injectWebSocket(server)

let shuttingDown = false
async function shutdown(): Promise<void> {
	if (shuttingDown) {
		return
	}
	shuttingDown = true
	await scheduler.close()
	await bus.close()
	await engine.close()
	server.close()
}

process.on("SIGINT", () => {
	void shutdown()
})
process.on("SIGTERM", () => {
	void shutdown()
})
