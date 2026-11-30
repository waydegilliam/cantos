import { databaseSchema } from "#/database/schema.ts"
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres"
import { readFile } from "node:fs/promises"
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

/** Applies the idempotent SQL schema migration on server startup. */
async function ensureDatabaseSchema(pool: Pool): Promise<void> {
	const sqlPath = join(import.meta.dirname, "../../migrations/0000_singleplayer_schema.sql")
	const sql = await readFile(sqlPath, "utf8")
	await pool.query(sql)
}

export { createDatabaseEngine, ensureDatabaseSchema }
export type { CantosDatabase, DatabaseEngine }
