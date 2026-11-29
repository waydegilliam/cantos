import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm"

import type { ResponsePart, ThreadItem, TurnResponse } from "@cantos/core"

import type { AuthContext } from "#/auth/context.ts"
import {
	apiTokens,
	organizationMemberships,
	organizations,
	spaces,
	threadItems,
	threads,
	users
} from "#/entity/index.ts"

import type { CantosDatabase } from "./engine.ts"
import type {
	CantosStore,
	CreateSpaceInput,
	CreateThreadInput,
	SpaceRecord,
	ThreadRecord,
	TurnResponsePatch
} from "./store.ts"

type DbThreadRow = typeof threads.$inferSelect

function toThreadRecord(row: DbThreadRow, spacePublicId: string): ThreadRecord {
	return {
		...row,
		spacePublicId,
		parentThreadId: row.parentThreadId ?? undefined,
		forkedFromSeq: row.forkedFromSeq ?? undefined
	}
}

function mergeResponsePart(current: TurnResponse, part: ResponsePart): TurnResponse {
	const existingIndex = current.parts.findIndex((existing) => existing.partKey === part.partKey)
	const parts = existingIndex === -1 ? [...current.parts, part] : current.parts.with(existingIndex, part)
	return { ...current, parts }
}

/** Drizzle-backed Postgres implementation of CantosStore. */
class PostgresStore implements CantosStore {
	private readonly db: CantosDatabase

	constructor(db: CantosDatabase) {
		this.db = db
	}

	async resolveApiToken(tokenHash: string): Promise<AuthContext | undefined> {
		const [row] = await this.db
			.select({
				organizationId: apiTokens.organizationId,
				userId: apiTokens.userId,
				role: organizationMemberships.role
			})
			.from(apiTokens)
			.innerJoin(
				organizationMemberships,
				and(
					eq(organizationMemberships.organizationId, apiTokens.organizationId),
					eq(organizationMemberships.userId, apiTokens.userId),
					eq(organizationMemberships.deleted, false)
				)
			)
			.where(and(eq(apiTokens.tokenHash, tokenHash), eq(apiTokens.deleted, false), isNull(apiTokens.revokedAt)))
			.limit(1)
		return row
	}

	async resolveDevAuth(): Promise<AuthContext | undefined> {
		const [row] = await this.db
			.select({
				organizationId: organizations.id,
				userId: users.id,
				role: organizationMemberships.role
			})
			.from(organizations)
			.innerJoin(organizationMemberships, eq(organizationMemberships.organizationId, organizations.id))
			.innerJoin(users, eq(users.id, organizationMemberships.userId))
			.where(and(eq(organizations.slug, "personal"), eq(users.email, "dev@cantos.local")))
			.limit(1)
		return row
	}

	listSpaces(organizationId: number): Promise<SpaceRecord[]> {
		return this.db
			.select()
			.from(spaces)
			.where(and(eq(spaces.organizationId, organizationId), eq(spaces.deleted, false)))
			.orderBy(desc(spaces.updatedAt))
	}

	async getSpaceByPublicId(organizationId: number, spacePublicId: string): Promise<SpaceRecord | undefined> {
		const [row] = await this.db
			.select()
			.from(spaces)
			.where(
				and(
					eq(spaces.organizationId, organizationId),
					eq(spaces.publicId, spacePublicId),
					eq(spaces.deleted, false)
				)
			)
			.limit(1)
		return row
	}

	async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
		const [created] = await this.db
			.insert(spaces)
			.values({
				organizationId: input.organizationId,
				createdByUserId: input.createdByUserId,
				name: input.name,
				defaultTier: input.defaultTier ?? "virtual",
				defaultHarness: input.defaultHarness ?? "claude"
			})
			.returning()
		if (created === undefined) {
			throw new Error("Failed to insert space")
		}
		return created
	}

	async listThreads(organizationId: number, spacePublicId?: string): Promise<ThreadRecord[]> {
		const baseFilter = and(eq(threads.organizationId, organizationId), eq(threads.deleted, false))
		const condition = spacePublicId === undefined ? baseFilter : and(baseFilter, eq(spaces.publicId, spacePublicId))
		const rows = await this.db
			.select({ thread: threads, spacePublicId: spaces.publicId })
			.from(threads)
			.innerJoin(spaces, eq(spaces.id, threads.spaceId))
			.where(condition)
			.orderBy(desc(threads.updatedAt))
		return rows.map((row) => toThreadRecord(row.thread, row.spacePublicId))
	}

	async getThreadByPublicId(organizationId: number, threadPublicId: string): Promise<ThreadRecord | undefined> {
		const [row] = await this.db
			.select({ thread: threads, spacePublicId: spaces.publicId })
			.from(threads)
			.innerJoin(spaces, eq(spaces.id, threads.spaceId))
			.where(
				and(
					eq(threads.organizationId, organizationId),
					eq(threads.publicId, threadPublicId),
					eq(threads.deleted, false)
				)
			)
			.limit(1)
		return row === undefined ? undefined : toThreadRecord(row.thread, row.spacePublicId)
	}

	async getThreadById(threadId: number): Promise<ThreadRecord | undefined> {
		const [row] = await this.db
			.select({ thread: threads, spacePublicId: spaces.publicId })
			.from(threads)
			.innerJoin(spaces, eq(spaces.id, threads.spaceId))
			.where(and(eq(threads.id, threadId), eq(threads.deleted, false)))
			.limit(1)
		return row === undefined ? undefined : toThreadRecord(row.thread, row.spacePublicId)
	}

	async createThread(input: CreateThreadInput): Promise<ThreadRecord> {
		const [space] = await this.db
			.select({ publicId: spaces.publicId })
			.from(spaces)
			.where(eq(spaces.id, input.spaceId))
			.limit(1)
		if (space === undefined) {
			throw new Error(`Space not found: ${input.spaceId}`)
		}
		const [created] = await this.db
			.insert(threads)
			.values({
				organizationId: input.organizationId,
				spaceId: input.spaceId,
				createdByUserId: input.createdByUserId,
				parentThreadId: input.parentThreadId,
				forkedFromSeq: input.forkedFromSeq,
				origin: input.origin ?? "user",
				title: input.title ?? "Untitled thread",
				executionTier: input.executionTier ?? "virtual",
				activeHarness: input.activeHarness ?? "claude",
				nativeSessions: {},
				state: "complete",
				lastSeq: 0
			})
			.returning()
		if (created === undefined) {
			throw new Error("Failed to insert thread")
		}
		return toThreadRecord(created, space.publicId)
	}

	async updateThread(
		threadId: number,
		patch: Partial<Pick<ThreadRecord, "title" | "activeHarness" | "state" | "nativeSessions">>
	): Promise<ThreadRecord | undefined> {
		const [updated] = await this.db
			.update(threads)
			.set({ ...patch, updatedAt: new Date() })
			.where(eq(threads.id, threadId))
			.returning()
		if (updated === undefined) {
			return undefined
		}
		const [space] = await this.db
			.select({ publicId: spaces.publicId })
			.from(spaces)
			.where(eq(spaces.id, updated.spaceId))
			.limit(1)
		return space === undefined ? undefined : toThreadRecord(updated, space.publicId)
	}

	async listThreadItems(threadId: number, afterSeq = 0): Promise<ThreadItem[]> {
		const rows = await this.db
			.select({ payload: threadItems.payload })
			.from(threadItems)
			.where(
				and(eq(threadItems.threadId, threadId), eq(threadItems.deleted, false), gt(threadItems.seq, afterSeq))
			)
			.orderBy(asc(threadItems.seq))
		return rows.map((row) => row.payload)
	}

	appendThreadItem<TItem extends ThreadItem>(
		organizationId: number,
		threadId: number,
		build: (seq: number) => TItem
	): Promise<TItem> {
		return this.db.transaction(async (tx) => {
			const [row] = await tx
				.update(threads)
				.set({ lastSeq: sql`${threads.lastSeq} + 1`, updatedAt: new Date() })
				.where(and(eq(threads.id, threadId), eq(threads.organizationId, organizationId)))
				.returning({ lastSeq: threads.lastSeq })
			if (row === undefined) {
				throw new Error(`Thread not found: ${threadId}`)
			}
			const item = build(row.lastSeq)
			await tx.insert(threadItems).values({
				organizationId,
				threadId,
				itemId: item.id,
				seq: item.seq,
				kind: item.kind,
				payload: item
			})
			return item
		})
	}

	async upsertTurnResponsePart(threadId: number, responseItemId: string, part: ResponsePart): Promise<void> {
		await this.db.transaction(async (tx) => {
			const [row] = await tx
				.select({ payload: threadItems.payload })
				.from(threadItems)
				.where(and(eq(threadItems.threadId, threadId), eq(threadItems.itemId, responseItemId)))
				.limit(1)
			if (row?.payload.kind !== "response") {
				return
			}
			const updated = mergeResponsePart(row.payload, part)
			await tx
				.update(threadItems)
				.set({ payload: updated, updatedAt: new Date() })
				.where(eq(threadItems.itemId, responseItemId))
		})
	}

	async updateTurnResponse(threadId: number, responseItemId: string, patch: TurnResponsePatch): Promise<void> {
		await this.db.transaction(async (tx) => {
			const [row] = await tx
				.select({ payload: threadItems.payload })
				.from(threadItems)
				.where(and(eq(threadItems.threadId, threadId), eq(threadItems.itemId, responseItemId)))
				.limit(1)
			if (row?.payload.kind !== "response") {
				return
			}
			const updated: TurnResponse = {
				...row.payload,
				...(patch.state === undefined ? {} : { state: patch.state }),
				...(patch.nativeSessionId === undefined ? {} : { nativeSessionId: patch.nativeSessionId }),
				...(patch.modelId === undefined ? {} : { modelId: patch.modelId }),
				...(patch.usage === undefined ? {} : { usage: patch.usage })
			}
			await tx
				.update(threadItems)
				.set({ payload: updated, updatedAt: new Date() })
				.where(eq(threadItems.itemId, responseItemId))
		})
	}
}

export { PostgresStore }
