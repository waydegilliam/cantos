import { Absurd } from "absurd-sdk"
import { eq } from "drizzle-orm"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import { fileURLToPath } from "node:url"
import type { Pool } from "pg"

import { organizationMemberships, organizations, spaces, users } from "#/entity/index.ts"

import type { CantosDatabase } from "./engine.ts"

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../migrations", import.meta.url))

/** Applies all pending versioned Drizzle SQL migrations (including the Absurd schema). */
async function runMigrations(db: CantosDatabase): Promise<void> {
	await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER })
}

async function ensureDevOrganizationAndUser(db: CantosDatabase): Promise<{ organizationId: number; userId: number }> {
	await db.insert(organizations).values({ slug: "personal", name: "Personal" }).onConflictDoNothing()
	await db.insert(users).values({ email: "dev@cantos.local", displayName: "Local Developer" }).onConflictDoNothing()

	const [org] = await db
		.select({ id: organizations.id })
		.from(organizations)
		.where(eq(organizations.slug, "personal"))
		.limit(1)
	const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, "dev@cantos.local")).limit(1)
	if (org === undefined || user === undefined) {
		throw new Error("Failed to seed dev organization or user")
	}
	return { organizationId: org.id, userId: user.id }
}

async function seedDevDatabase(db: CantosDatabase): Promise<void> {
	const { organizationId, userId } = await ensureDevOrganizationAndUser(db)
	await db.insert(organizationMemberships).values({ organizationId, userId, role: "owner" }).onConflictDoNothing()

	const existingSpaces = await db
		.select({ id: spaces.id })
		.from(spaces)
		.where(eq(spaces.organizationId, organizationId))
		.limit(1)
	if (existingSpaces.length === 0) {
		await db.insert(spaces).values({
			organizationId,
			createdByUserId: userId,
			name: "General",
			defaultTier: "virtual",
			defaultHarness: "claude"
		})
	}
}

/** Runs migrations, provisions the Absurd queue, and optionally seeds local dev tenancy data. */
async function bootstrapDatabase(options: {
	pool: Pool
	db: CantosDatabase
	absurdQueue: string
	seedDevData: boolean
}): Promise<void> {
	await runMigrations(options.db)

	const absurd = new Absurd({ db: options.pool, queueName: options.absurdQueue })
	await absurd.createQueue(options.absurdQueue)

	if (options.seedDevData) {
		await seedDevDatabase(options.db)
	}
}

export { bootstrapDatabase, MIGRATIONS_FOLDER, runMigrations }
