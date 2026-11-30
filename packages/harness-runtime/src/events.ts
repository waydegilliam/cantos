import type {
	HarnessId,
	PartDelta,
	PromotedToolKind,
	ResponsePart,
	TerminalRunState,
	TurnStreamEvent,
	TurnUsage
} from "@cantos/core"

/** Manages monotonic sequence numbers, part indices, and canonical TurnStreamEvent construction. */
class TurnEventBuilder {
	readonly #turnId: string
	#seq = 0
	#nextIndex = 0

	constructor(turnId: string) {
		this.#turnId = turnId
	}

	sessionBound(harnessId: HarnessId, nativeSessionId: string, modelId?: string): TurnStreamEvent {
		return {
			eventKind: "session_bound",
			turnId: this.#turnId,
			harnessId,
			nativeSessionId,
			modelId
		}
	}

	openPart(part: ResponsePart): { index: number; event: TurnStreamEvent } {
		const index = this.#nextIndex
		this.#nextIndex += 1
		const seq = this.#seq
		this.#seq += 1
		return {
			index,
			event: {
				eventKind: "part_start",
				turnId: this.#turnId,
				seq,
				index,
				part
			}
		}
	}

	delta(index: number, delta: PartDelta): TurnStreamEvent {
		const seq = this.#seq
		this.#seq += 1
		return {
			eventKind: "part_delta",
			turnId: this.#turnId,
			seq,
			index,
			delta
		}
	}

	toolProgress(callId: string, chunk: string): TurnStreamEvent {
		return {
			eventKind: "tool_progress",
			turnId: this.#turnId,
			callId,
			chunk
		}
	}

	closePart(index: number, part: ResponsePart): TurnStreamEvent {
		const seq = this.#seq
		this.#seq += 1
		return {
			eventKind: "part_end",
			turnId: this.#turnId,
			seq,
			index,
			part
		}
	}

	emitAtomicPart(part: ResponsePart): [TurnStreamEvent, TurnStreamEvent] {
		const opened = this.openPart(part)
		return [opened.event, this.closePart(opened.index, part)]
	}

	finish(
		state: TerminalRunState,
		opts?: {
			usage?: TurnUsage
			errorMessage?: string
			pendingWork?: { backgroundTasks: number; scheduledWakeups: number }
		}
	): TurnStreamEvent {
		const seq = this.#seq
		this.#seq += 1
		return {
			eventKind: "turn_finished",
			turnId: this.#turnId,
			seq,
			state,
			usage: opts?.usage,
			errorMessage: opts?.errorMessage,
			pendingWork: opts?.pendingWork
		}
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>
	}
	return undefined
}

function readString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (record === undefined) {
		return undefined
	}
	for (const key of keys) {
		const value = record[key]
		if (typeof value === "string" && value.length > 0) {
			return value
		}
	}
	return undefined
}

/** Normalizes native tool names and arguments across Claude, Codex, and Antigravity into PromotedToolKind. */
function promoteToolKind(rawName: string, rawArgs: unknown): PromotedToolKind {
	const name = rawName.toLowerCase()
	const args = asRecord(rawArgs)

	if (name === "bash" || name === "exec_command" || name === "run_command" || name === "write_stdin") {
		return {
			kind: "shell",
			command: readString(args, ["command", "cmd", "CommandLine", "chars"]) ?? rawName,
			cwd: readString(args, ["cwd", "workdir", "Cwd"])
		}
	}
	if (name === "read" || name === "read_file" || name === "view_image") {
		return {
			kind: "file_read",
			path: readString(args, ["file_path", "path", "Path"]) ?? ""
		}
	}
	if (
		name === "edit" ||
		name === "write" ||
		name === "edit_file" ||
		name === "write_file" ||
		name === "apply_patch"
	) {
		return {
			kind: "file_edit",
			path: readString(args, ["file_path", "path", "Path"]) ?? "",
			diff: typeof rawArgs === "string" ? rawArgs : undefined
		}
	}
	if (name === "grep" || name === "glob" || name === "websearch" || name === "search_web" || name === "web__run") {
		return {
			kind: "search",
			query: readString(args, ["pattern", "query", "q"]) ?? ""
		}
	}
	return { kind: "other" }
}

export { promoteToolKind, TurnEventBuilder }
