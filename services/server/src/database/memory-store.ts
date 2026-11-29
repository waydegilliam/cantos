import { randomUUID } from "node:crypto"

import type { ResponsePart, ThreadItem, TurnResponse } from "@cantos/core"

import { DEV_AUTH_CONTEXT, type AuthContext } from "#/auth/context.ts"

import type {
	CantosStore,
	CreateSpaceInput,
	CreateThreadInput,
	SpaceRecord,
	ThreadRecord,
	TurnResponsePatch
} from "./store.ts"

/** In-memory CantosStore implementation for unit and integration tests. */
class MemoryStore implements CantosStore {
	private nextId = 1
	private readonly tokens = new Map<string, AuthContext>()
	private readonly spaces = new Map<number, SpaceRecord>()
	private readonly threads = new Map<number, ThreadRecord>()
	private readonly items = new Map<number, ThreadItem[]>()

	addApiToken(tokenHash: string, auth: AuthContext): void {
		this.tokens.set(tokenHash, auth)
	}

	resolveApiToken(tokenHash: string): Promise<AuthContext | undefined> {
		return Promise.resolve(this.tokens.get(tokenHash))
	}

	resolveDevAuth(): Promise<AuthContext | undefined> {
		return Promise.resolve(DEV_AUTH_CONTEXT)
	}

	listSpaces(organizationId: number): Promise<SpaceRecord[]> {
		return Promise.resolve(
			[...this.spaces.values()]
				.filter((space) => space.organizationId === organizationId && !space.deleted)
				.toSorted((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())
		)
	}

	getSpaceByPublicId(organizationId: number, spacePublicId: string): Promise<SpaceRecord | undefined> {
		const match = [...this.spaces.values()].find(
			(space) => space.organizationId === organizationId && space.publicId === spacePublicId && !space.deleted
		)
		return Promise.resolve(match)
	}

	createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
		const now = new Date()
		const record: SpaceRecord = {
			id: this.nextId++,
			publicId: randomUUID(),
			organizationId: input.organizationId,
			createdByUserId: input.createdByUserId,
			name: input.name,
			defaultTier: input.defaultTier ?? "virtual",
			defaultHarness: input.defaultHarness ?? "claude",
			deleted: false,
			createdAt: now,
			updatedAt: now
		}
		this.spaces.set(record.id, record)
		return Promise.resolve(record)
	}

	listThreads(organizationId: number, spacePublicId?: string): Promise<ThreadRecord[]> {
		return Promise.resolve(
			[...this.threads.values()]
				.filter(
					(thread) =>
						thread.organizationId === organizationId &&
						!thread.deleted &&
						(spacePublicId === undefined || thread.spacePublicId === spacePublicId)
				)
				.toSorted((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())
		)
	}

	getThreadByPublicId(organizationId: number, threadPublicId: string): Promise<ThreadRecord | undefined> {
		const match = [...this.threads.values()].find(
			(thread) =>
				thread.organizationId === organizationId && thread.publicId === threadPublicId && !thread.deleted
		)
		return Promise.resolve(match)
	}

	getThreadById(threadId: number): Promise<ThreadRecord | undefined> {
		const thread = this.threads.get(threadId)
		return Promise.resolve(thread?.deleted === false ? thread : undefined)
	}

	createThread(input: CreateThreadInput): Promise<ThreadRecord> {
		const space = this.spaces.get(input.spaceId)
		if (space === undefined) {
			return Promise.reject(new Error(`Space not found: ${input.spaceId}`))
		}
		const now = new Date()
		const record: ThreadRecord = {
			id: this.nextId++,
			publicId: randomUUID(),
			organizationId: input.organizationId,
			spaceId: input.spaceId,
			spacePublicId: space.publicId,
			createdByUserId: input.createdByUserId,
			parentThreadId: input.parentThreadId,
			forkedFromSeq: input.forkedFromSeq,
			origin: input.origin ?? "user",
			title: input.title ?? "Untitled thread",
			executionTier: input.executionTier ?? "virtual",
			activeHarness: input.activeHarness ?? "claude",
			nativeSessions: {},
			state: "complete",
			lastSeq: 0,
			deleted: false,
			createdAt: now,
			updatedAt: now
		}
		this.threads.set(record.id, record)
		this.items.set(record.id, [])
		return Promise.resolve(record)
	}

	updateThread(
		threadId: number,
		patch: Partial<Pick<ThreadRecord, "title" | "activeHarness" | "state" | "nativeSessions">>
	): Promise<ThreadRecord | undefined> {
		const existing = this.threads.get(threadId)
		if (existing === undefined) {
			return Promise.resolve(undefined)
		}
		const updated: ThreadRecord = { ...existing, ...patch, updatedAt: new Date() }
		this.threads.set(threadId, updated)
		return Promise.resolve(updated)
	}

	listThreadItems(threadId: number, afterSeq = 0): Promise<ThreadItem[]> {
		const list = this.items.get(threadId) ?? []
		return Promise.resolve(
			list.filter((item) => item.seq > afterSeq).toSorted((left, right) => left.seq - right.seq)
		)
	}

	appendThreadItem<TItem extends ThreadItem>(
		organizationId: number,
		threadId: number,
		build: (seq: number) => TItem
	): Promise<TItem> {
		const thread = this.threads.get(threadId)
		if (thread?.organizationId !== organizationId) {
			return Promise.reject(new Error(`Thread not found: ${threadId}`))
		}
		const nextSeq = thread.lastSeq + 1
		const item = build(nextSeq)
		this.threads.set(threadId, { ...thread, lastSeq: nextSeq, updatedAt: new Date() })
		const list = this.items.get(threadId) ?? []
		list.push(item)
		this.items.set(threadId, list)
		return Promise.resolve(item)
	}

	upsertTurnResponsePart(threadId: number, responseItemId: string, part: ResponsePart): Promise<void> {
		const list = this.items.get(threadId)
		const index = list?.findIndex((item) => item.id === responseItemId) ?? -1
		const current = index === -1 ? undefined : list?.[index]
		if (list === undefined || current?.kind !== "response") {
			return Promise.resolve()
		}
		const existingPartIndex = current.parts.findIndex((existing) => existing.partKey === part.partKey)
		const parts = existingPartIndex === -1 ? [...current.parts, part] : current.parts.with(existingPartIndex, part)
		list[index] = { ...current, parts }
		return Promise.resolve()
	}

	updateTurnResponse(threadId: number, responseItemId: string, patch: TurnResponsePatch): Promise<void> {
		const list = this.items.get(threadId)
		const index = list?.findIndex((item) => item.id === responseItemId) ?? -1
		const current = index === -1 ? undefined : list?.[index]
		if (list === undefined || current?.kind !== "response") {
			return Promise.resolve()
		}
		const updated: TurnResponse = {
			...current,
			...(patch.state === undefined ? {} : { state: patch.state }),
			...(patch.nativeSessionId === undefined ? {} : { nativeSessionId: patch.nativeSessionId }),
			...(patch.modelId === undefined ? {} : { modelId: patch.modelId }),
			...(patch.usage === undefined ? {} : { usage: patch.usage })
		}
		list[index] = updated
		return Promise.resolve()
	}
}

export { MemoryStore }
