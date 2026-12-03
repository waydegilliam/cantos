import { databaseSchema } from "#/database/schema.ts"
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import { join } from "node:path"
import { Pool } from "pg"

type CantosDatabase = NodePgDatabase<typeof databaseSchema>

interface DatabaseEngine {
	pool: Pool
	db: CantosDatabase
	close: () => Promise<void>
}

/** Creates a pooled Postgres connection and Drizzle ORM instance for singleplayer Cantos. */
function createDatabaseEngine(databaseUrl: string): DatabaseEngine {
	const pool = new Pool({ connectionString: databaseUrl })
	const db = drizzle(pool, { schema: databaseSchema })
	return {
		pool,
		db,
		async close() {
			await pool.end()
		}
	}
}

/** Applies pending Drizzle SQL migrations idempotently via Drizzle's migration journal. */
async function ensureDatabaseSchema(db: CantosDatabase): Promise<void> {
	const migrationsFolder = join(import.meta.dirname, "../../migrations")
	await migrate(db, { migrationsFolder })
}

export { createDatabaseEngine, ensureDatabaseSchema }
export type { CantosDatabase, DatabaseEngine }
