import type {
	ExecutionTier,
	HarnessId,
	ResponsePart,
	RunState,
	ThreadItem,
	ThreadOrigin,
	TurnUsage
} from "@cantos/core"

import type { AuthContext } from "#/auth/context.ts"

interface SpaceRecord {
	id: number
	publicId: string
	organizationId: number
	createdByUserId: number
	name: string
	defaultTier: ExecutionTier
	defaultHarness: HarnessId
	deleted: boolean
	createdAt: Date
	updatedAt: Date
}

interface ThreadRecord {
	id: number
	publicId: string
	organizationId: number
	spaceId: number
	spacePublicId: string
	createdByUserId: number
	parentThreadId: number | undefined
	forkedFromSeq: number | undefined
	origin: ThreadOrigin
	title: string
	executionTier: ExecutionTier
	activeHarness: HarnessId
	nativeSessions: Partial<Record<HarnessId, string>>
	state: RunState
	lastSeq: number
	deleted: boolean
	createdAt: Date
	updatedAt: Date
}

interface CreateSpaceInput {
	organizationId: number
	createdByUserId: number
	name: string
	defaultTier?: ExecutionTier
	defaultHarness?: HarnessId
}

interface CreateThreadInput {
	organizationId: number
	spaceId: number
	createdByUserId: number
	title?: string
	executionTier?: ExecutionTier
	activeHarness?: HarnessId
	parentThreadId?: number
	forkedFromSeq?: number
	origin?: ThreadOrigin
}

interface TurnResponsePatch {
	state?: RunState
	nativeSessionId?: string
	modelId?: string
	usage?: TurnUsage
}

/** Persistence contract for tenancy auth, spaces, threads, and append-only thread items. */
interface CantosStore {
	resolveApiToken: (tokenHash: string) => Promise<AuthContext | undefined>
	resolveDevAuth: () => Promise<AuthContext | undefined>

	listSpaces: (organizationId: number) => Promise<SpaceRecord[]>
	getSpaceByPublicId: (organizationId: number, spacePublicId: string) => Promise<SpaceRecord | undefined>
	createSpace: (input: CreateSpaceInput) => Promise<SpaceRecord>

	listThreads: (organizationId: number, spacePublicId?: string) => Promise<ThreadRecord[]>
	getThreadByPublicId: (organizationId: number, threadPublicId: string) => Promise<ThreadRecord | undefined>
	getThreadById: (threadId: number) => Promise<ThreadRecord | undefined>
	createThread: (input: CreateThreadInput) => Promise<ThreadRecord>
	updateThread: (
		threadId: number,
		patch: Partial<Pick<ThreadRecord, "title" | "activeHarness" | "state" | "nativeSessions">>
	) => Promise<ThreadRecord | undefined>

	listThreadItems: (threadId: number, afterSeq?: number) => Promise<ThreadItem[]>
	appendThreadItem: <TItem extends ThreadItem>(
		organizationId: number,
		threadId: number,
		build: (seq: number) => TItem
	) => Promise<TItem>
	upsertTurnResponsePart: (threadId: number, responseItemId: string, part: ResponsePart) => Promise<void>
	updateTurnResponse: (threadId: number, responseItemId: string, patch: TurnResponsePatch) => Promise<void>
}

export type { CantosStore, CreateSpaceInput, CreateThreadInput, SpaceRecord, ThreadRecord, TurnResponsePatch }
