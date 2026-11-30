import type { HarnessId } from "./schemas/harness.ts"
import type { PromotedToolKind, ResponsePart } from "./schemas/parts.ts"
import type { ControlEntry, ThreadItem, TurnRequest, TurnResponse } from "./schemas/thread-items.ts"

/** Tool call combined with its matching tool return and live progress chunks. */
interface PairedToolCall {
	callId: string
	toolKind: PromotedToolKind
	rawName: string
	rawArgs: unknown
	result?: {
		content: unknown
		isError?: boolean
		durationMs?: number
	}
	progressChunks: string[]
}

type PairedTimelineEntry =
	| { entryKind: "text"; partKey: string; content: string }
	| { entryKind: "thinking"; partKey: string; content: string; harnessId: HarnessId }
	| { entryKind: "tool"; partKey: string; tool: PairedToolCall }

interface CompiledHandoff {
	fromHarnesses: HarnessId[]
	content: string
}

function indexToolReturns(parts: readonly ResponsePart[]) {
	const map = new Map<string, Extract<ResponsePart, { partKind: "harness-tool-return" }>>()
	for (const part of parts) {
		if (part.partKind === "harness-tool-return") {
			map.set(part.callId, part)
		}
	}
	return map
}

/** Projects append-only response parts into paired UI timeline entries. */
function pairTools(
	parts: readonly ResponsePart[],
	progressByCallId?: ReadonlyMap<string, readonly string[]>
): PairedTimelineEntry[] {
	const returnsByCallId = indexToolReturns(parts)
	const entries: PairedTimelineEntry[] = []

	for (const part of parts) {
		if (part.partKind === "text") {
			entries.push({ entryKind: "text", partKey: part.partKey, content: part.content })
		} else if (part.partKind === "thinking") {
			entries.push({
				entryKind: "thinking",
				partKey: part.partKey,
				content: part.content,
				harnessId: part.harnessId
			})
		} else if (part.partKind === "harness-tool-call") {
			const toolReturn = returnsByCallId.get(part.callId)
			const progress = progressByCallId?.get(part.callId)
			entries.push({
				entryKind: "tool",
				partKey: part.partKey,
				tool: {
					callId: part.callId,
					toolKind: part.toolKind,
					rawName: part.rawName,
					rawArgs: part.rawArgs,
					result: toolReturn
						? {
								content: toolReturn.content,
								isError: toolReturn.isError,
								durationMs: toolReturn.durationMs
							}
						: undefined,
					progressChunks: progress ? [...progress] : []
				}
			})
		}
	}
	return entries
}

function serializeValue(value: unknown): string {
	if (typeof value === "string") {
		return value
	}
	try {
		return JSON.stringify(value)
	} catch {
		return String(value)
	}
}

function formatRequestBlock(item: TurnRequest): string | undefined {
	const lines: string[] = []
	for (const part of item.parts) {
		if (part.partKind === "user-prompt") {
			lines.push(part.text)
		} else if (part.partKind === "attachment") {
			lines.push(`[attachment: ${part.name ?? part.uri} (${part.mediaType})]`)
		}
	}
	return lines.length > 0 ? `[user seq=${item.seq}]\n${lines.join("\n")}` : undefined
}

function formatResponseBlock(item: TurnResponse): string | undefined {
	const lines: string[] = []
	for (const part of item.parts) {
		if (part.partKind === "text") {
			lines.push(part.content)
		} else if (part.partKind === "harness-tool-call") {
			lines.push(`[tool_call name=${part.rawName} callId=${part.callId}] ${serializeValue(part.rawArgs)}`)
		} else if (part.partKind === "harness-tool-return") {
			const status = part.isError === true ? "error" : "ok"
			lines.push(`[tool_return callId=${part.callId} status=${status}] ${serializeValue(part.content)}`)
		}
	}
	return lines.length > 0 ? `[assistant harness=${item.harnessId} seq=${item.seq}]\n${lines.join("\n")}` : undefined
}

function formatControlBlock(item: ControlEntry): string | undefined {
	return item.visibleToHandoff ? `[control seq=${item.seq}] ${serializeValue(item.event)}` : undefined
}

function findHandoffStartIndex(
	items: readonly ThreadItem[],
	targetHarness: HarnessId,
	hasExistingTargetSession: boolean
): number {
	if (!hasExistingTargetSession) {
		return 0
	}
	for (let idx = items.length - 1; idx >= 0; idx -= 1) {
		const item = items[idx]
		if (item?.kind === "response" && item.harnessId === targetHarness) {
			return idx + 1
		}
	}
	return 0
}

function formatThreadItem(item: ThreadItem): string | undefined {
	if (item.kind === "request") {
		return formatRequestBlock(item)
	}
	if (item.kind === "response") {
		return formatResponseBlock(item)
	}
	return formatControlBlock(item)
}

function collectHandoffSlice(items: readonly ThreadItem[], targetHarness: HarnessId) {
	const seenHarnesses = new Set<HarnessId>()
	const blocks: string[] = []
	for (const item of items) {
		if (item.kind === "response" && item.harnessId !== targetHarness) {
			seenHarnesses.add(item.harnessId)
		}
		const block = formatThreadItem(item)
		if (block !== undefined) {
			blocks.push(block)
		}
	}
	return { seenHarnesses, blocks }
}

/** Compiles a deterministic verbatim handoff block for cross-harness switches (delta-only on switch-back). */
function compileHandoffContext(
	items: readonly ThreadItem[],
	targetHarness: HarnessId,
	hasExistingTargetSession: boolean
): CompiledHandoff | undefined {
	const startIndex = findHandoffStartIndex(items, targetHarness, hasExistingTargetSession)
	const { seenHarnesses, blocks } = collectHandoffSlice(items.slice(startIndex), targetHarness)
	if (blocks.length === 0 || seenHarnesses.size === 0) {
		return undefined
	}

	const fromHarnesses = [...seenHarnesses]
	const mode = hasExistingTargetSession ? "delta" : "full"
	const content = [
		`<cantos:handoff_context mode="${mode}" from="${fromHarnesses.join(",")}">`,
		blocks.join("\n\n"),
		"</cantos:handoff_context>"
	].join("\n")

	return { fromHarnesses, content }
}

export { compileHandoffContext, pairTools }
export type { CompiledHandoff, PairedTimelineEntry, PairedToolCall }
