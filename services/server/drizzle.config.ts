import { defineConfig } from "drizzle-kit"
import { env } from "node:process"

export default defineConfig({
	schema: "./src/database/schema.ts",
	out: "./migrations",
	dialect: "postgresql",
	dbCredentials: {
		url: env.DATABASE_URL ?? "postgresql://cantos:cantos@localhost:5432/cantos"
	}
})
