import { createServerApp } from "#/app.ts"
import { createDatabaseEngine, ensureDatabaseSchema } from "#/database/engine.ts"
import { PostgresStore } from "#/database/postgres-store.ts"
import { JustBashVirtualEnvironment } from "#/runtime/virtual-env.ts"
import { loadSettings } from "#/settings.ts"
import { serve } from "@hono/node-server"

import type { HarnessToolEnvironment } from "@cantos/core"
import { createClaudeHarnessAdapter } from "@cantos/harness-claude"
import { createCodexHarnessAdapter } from "@cantos/harness-codex"

const settings = loadSettings()
const engine = createDatabaseEngine(settings.databaseUrl)
await ensureDatabaseSchema(engine.db)

const store = new PostgresStore(engine.db)
const virtualEnvs = new Map<string, HarnessToolEnvironment>()

function getVirtualEnv(conversationId: string): HarnessToolEnvironment {
	let env = virtualEnvs.get(conversationId)
	if (env === undefined) {
		env = new JustBashVirtualEnvironment()
		virtualEnvs.set(conversationId, env)
	}
	return env
}

const app = createServerApp({
	store,
	adapters: {
		claude: createClaudeHarnessAdapter(),
		codex: createCodexHarnessAdapter()
	},
	getVirtualEnv
})

const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port }, (info) => {
	console.log(`cantos-server listening on http://${info.address}:${info.port}`)
})

let shuttingDown = false
async function shutdown(): Promise<void> {
	if (shuttingDown) {
		return
	}
	shuttingDown = true
	server.close()
	await engine.close()
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		void shutdown()
	})
}
