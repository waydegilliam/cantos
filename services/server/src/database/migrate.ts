import { loadSettings } from "#/settings.ts"

import { createDatabaseEngine } from "./engine.ts"
import { runMigrations } from "./migrations.ts"

const settings = loadSettings()
const engine = createDatabaseEngine(settings.databaseUrl)

try {
	await runMigrations(engine.db)
	console.log("Drizzle migrations applied")
} finally {
	await engine.close()
}
