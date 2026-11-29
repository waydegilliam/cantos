import { z } from "zod"

import { ExecutionTierSchema, HarnessIdSchema } from "@cantos/core"

const SettingsSchema = z.object({
	port: z.coerce.number().int().positive().default(3001),
	host: z.string().default("127.0.0.1"),
	databaseUrl: z.string().default("postgresql://cantos:cantos@localhost:5432/cantos"),
	redisUrl: z.string().default("redis://localhost:6379"),
	devAuth: z.boolean().default(true),
	defaultHarness: HarnessIdSchema.default("claude"),
	defaultTier: ExecutionTierSchema.default("virtual"),
	absurdQueue: z.string().default("runtime:virtual")
})

type Settings = z.infer<typeof SettingsSchema>

/** Parses and validates cantos-server configuration from environment variables. */
function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
	return SettingsSchema.parse({
		port: env.PORT,
		host: env.HOST,
		databaseUrl: env.DATABASE_URL,
		redisUrl: env.REDIS_URL,
		devAuth:
			env.CANTOS_DEV_AUTH === undefined ? true : env.CANTOS_DEV_AUTH !== "0" && env.CANTOS_DEV_AUTH !== "false",
		defaultHarness: env.CANTOS_DEFAULT_HARNESS,
		defaultTier: env.CANTOS_DEFAULT_TIER,
		absurdQueue: env.CANTOS_ABSURD_QUEUE
	})
}

export { loadSettings }
export type { Settings }
