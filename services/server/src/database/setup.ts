import { loadSettings } from "#/settings.ts"

import { createDatabaseEngine } from "./engine.ts"
import { bootstrapDatabase } from "./migrations.ts"

const settings = loadSettings()
const engine = createDatabaseEngine(settings.databaseUrl)

try {
	await bootstrapDatabase({
		pool: engine.pool,
		db: engine.db,
		absurdQueue: settings.absurdQueue,
		seedDevData: settings.devAuth
	})
	console.log(`Database bootstrapped (queue=${settings.absurdQueue}, devSeed=${String(settings.devAuth)})`)
} finally {
	await engine.close()
}
