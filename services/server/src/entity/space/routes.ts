import type { Hono } from "hono"
import { z } from "zod"

import type { ServerEnv } from "#/auth/context.ts"
import type { CantosStore, SpaceRecord } from "#/database/store.ts"

import { SpaceCreateSchema, type SpacePublic } from "./models.ts"

/** Projects an internal SpaceRecord into its public API representation. */
function toSpacePublic(record: SpaceRecord): SpacePublic {
	return {
		publicId: record.publicId,
		name: record.name,
		defaultTier: record.defaultTier,
		defaultHarness: record.defaultHarness,
		createdAt: record.createdAt,
		updatedAt: record.updatedAt
	}
}

/** Registers organization-scoped Space CRUD routes on the Hono app. */
function registerSpaceRoutes(app: Hono<ServerEnv>, store: CantosStore): void {
	app.get("/api/spaces", async (ctx) => {
		const rows = await store.listSpaces(ctx.get("auth").organizationId)
		return ctx.json({ spaces: rows.map((row) => toSpacePublic(row)) })
	})

	app.post("/api/spaces", async (ctx) => {
		const auth = ctx.get("auth")
		const rawBody: unknown = await ctx.req.json().catch(() => undefined)
		const body = SpaceCreateSchema.safeParse(rawBody)
		if (!body.success) {
			return ctx.json({ error: "Invalid request body", details: z.treeifyError(body.error) }, 400)
		}
		const created = await store.createSpace({
			organizationId: auth.organizationId,
			createdByUserId: auth.userId,
			name: body.data.name,
			defaultTier: body.data.defaultTier,
			defaultHarness: body.data.defaultHarness
		})
		return ctx.json({ space: toSpacePublic(created) }, 201)
	})
}

export { registerSpaceRoutes, toSpacePublic }
