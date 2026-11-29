import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import { Pool } from "pg"

import { databaseSchema } from "#/entity/index.ts"

type CantosDatabase = NodePgDatabase<typeof databaseSchema>

interface DatabaseEngine {
	pool: Pool
	db: CantosDatabase
	close: () => Promise<void>
}

/** Creates a pooled Postgres connection and Drizzle ORM instance bound to all entity schemas. */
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

export { createDatabaseEngine }
export type { CantosDatabase, DatabaseEngine }
