import { z } from "zod"

const Settings = z.object({
	port: z.coerce.number().int().positive().default(3001),
	host: z.string().default("127.0.0.1"),
	databaseUrl: z.string().default("postgresql://cantos:cantos@localhost:5432/cantos")
})

type Settings = z.infer<typeof Settings>

/** Parses singleplayer server configuration from environment variables. */
function loadSettings(): Settings {
	return Settings.parse({
		port: process.env.PORT,
		host: process.env.HOST,
		databaseUrl: process.env.DATABASE_URL
	})
}

export { loadSettings }
