import { z } from "zod"

const Settings = z.object({
	port: z.coerce.number().int().positive().default(3001),
	host: z.string().default("127.0.0.1"),
	databaseUrl: z.string().default("postgresql://cantos:cantos@localhost:5432/cantos")
})

type Settings = z.infer<typeof Settings>

/** Parses singleplayer server configuration from environment variables. */
function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
	return Settings.parse({
		port: env.PORT,
		host: env.HOST,
		databaseUrl: env.DATABASE_URL
	})
}

export { loadSettings, Settings }
