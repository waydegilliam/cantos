import { z } from "zod"

const SettingsSchema = z.object({
	port: z.coerce.number().int().positive().default(3001),
	host: z.string().default("127.0.0.1"),
	databaseUrl: z.string().default("postgresql://cantos:cantos@localhost:5432/cantos")
})

type Settings = z.infer<typeof SettingsSchema>

/** Parses singleplayer server configuration from environment variables. */
function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
	return SettingsSchema.parse({
		port: env.PORT,
		host: env.HOST,
		databaseUrl: env.DATABASE_URL
	})
}

export { loadSettings }
export type { Settings }
