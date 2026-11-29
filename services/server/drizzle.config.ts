import { defineConfig } from "drizzle-kit"

export default defineConfig({
	schema: "./src/entity/**/models.ts",
	out: "./migrations",
	dialect: "postgresql",
	dbCredentials: {
		url: process.env.DATABASE_URL ?? "postgresql://cantos:cantos@localhost:5432/cantos"
	}
})
