import type { PromotedToolKind, TurnRequest } from "@cantos/core"

/** Combines optional handoff context and request parts into a single harness prompt string. */
function buildPromptText(request: TurnRequest, handoffContext?: string): string {
	const sections: string[] = []
	if (handoffContext !== undefined && handoffContext.length > 0) {
		sections.push(handoffContext)
	}
	for (const part of request.parts) {
		if (part.partKind === "user-prompt") {
			sections.push(part.text)
		} else if (part.partKind === "handoff-context") {
			sections.push(part.content)
		} else {
			sections.push(`[Attachment: ${part.name ?? part.uri} (${part.mediaType})]`)
		}
	}
	return sections.join("\n\n")
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined
	}
	return Object.fromEntries(Object.entries(value))
}

function readStringField(record: unknown, key: string): string | undefined {
	const obj = asRecord(record)
	const value = obj?.[key]
	return typeof value === "string" ? value : undefined
}

function classifyShellTool(rawArgs: unknown): PromotedToolKind {
	const command = readStringField(rawArgs, "command") ?? ""
	const cwd = readStringField(rawArgs, "cwd")
	return { kind: "shell", command, ...(cwd === undefined ? {} : { cwd }) }
}

/** Maps a native tool name and argument payload onto a promoted UI tool kind. */
function classifyToolKind(rawName: string, rawArgs: unknown): PromotedToolKind {
	const normalized = rawName.toLowerCase()
	if (normalized.includes("bash") || normalized.includes("shell") || normalized.includes("exec")) {
		return classifyShellTool(rawArgs)
	}
	if (normalized.includes("write") || normalized.includes("edit") || normalized.includes("patch")) {
		return {
			kind: "file_edit",
			path: readStringField(rawArgs, "path") ?? readStringField(rawArgs, "file_path") ?? ""
		}
	}
	if (normalized.includes("read") || normalized.includes("list")) {
		return {
			kind: "file_read",
			path: readStringField(rawArgs, "path") ?? readStringField(rawArgs, "file_path") ?? ""
		}
	}
	if (normalized.includes("grep") || normalized.includes("search") || normalized.includes("find")) {
		return { kind: "search", query: readStringField(rawArgs, "query") ?? readStringField(rawArgs, "pattern") ?? "" }
	}
	return { kind: "other" }
}

export { asRecord, buildPromptText, classifyToolKind, readStringField }
