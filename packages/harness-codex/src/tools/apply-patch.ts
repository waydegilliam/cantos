import { resolve } from "node:path"

import type { HarnessToolEnvironment } from "@cantos/core"

interface UpdateChunk {
	oldLines: string[]
	newLines: string[]
}

type PatchHunk =
	| { kind: "add"; path: string; contents: string }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; movePath?: string; chunks: UpdateChunk[] }

const BEGIN_PATCH = "*** Begin Patch"
const END_PATCH = "*** End Patch"
const ADD_PREFIX = "*** Add File: "
const DELETE_PREFIX = "*** Delete File: "
const UPDATE_PREFIX = "*** Update File: "
const MOVE_PREFIX = "*** Move to: "

interface PatchCursor {
	lines: readonly string[]
	idx: number
}

function parseAddHunk(cursor: PatchCursor, path: string): PatchHunk {
	const addedLines: string[] = []
	while (cursor.idx < cursor.lines.length && !(cursor.lines[cursor.idx] ?? "").startsWith("*** ")) {
		const bodyLine = cursor.lines[cursor.idx] ?? ""
		if (bodyLine.startsWith("+")) {
			addedLines.push(bodyLine.slice(1))
		}
		cursor.idx += 1
	}
	return { kind: "add", path, contents: addedLines.join("\n") + (addedLines.length > 0 ? "\n" : "") }
}

function stepChunkLine(cursor: PatchCursor, state: { oldLines: string[]; newLines: string[] }): boolean {
	const hunkLine = cursor.lines[cursor.idx] ?? ""
	if (hunkLine === "*** End of File") {
		cursor.idx += 1
		return false
	}
	if (hunkLine.startsWith("*** ") || hunkLine.startsWith("@@")) {
		return false
	}
	if (hunkLine.startsWith("+")) {
		state.newLines.push(hunkLine.slice(1))
	} else if (hunkLine.startsWith("-")) {
		state.oldLines.push(hunkLine.slice(1))
	} else if (hunkLine.startsWith(" ")) {
		const text = hunkLine.slice(1)
		state.oldLines.push(text)
		state.newLines.push(text)
	} else if (hunkLine.length === 0) {
		state.oldLines.push("")
		state.newLines.push("")
	}
	cursor.idx += 1
	return true
}

function parseUpdateHunk(cursor: PatchCursor, path: string): PatchHunk {
	const nextLine = cursor.lines[cursor.idx] ?? ""
	const movePath = nextLine.startsWith(MOVE_PREFIX) ? nextLine.slice(MOVE_PREFIX.length).trim() : undefined
	if (movePath !== undefined) {
		cursor.idx += 1
	}
	const chunks: UpdateChunk[] = []
	while (cursor.idx < cursor.lines.length && !(cursor.lines[cursor.idx] ?? "").startsWith("*** ")) {
		if ((cursor.lines[cursor.idx] ?? "").startsWith("@@")) {
			cursor.idx += 1
		}
		const chunk: UpdateChunk = { oldLines: [], newLines: [] }
		while (cursor.idx < cursor.lines.length && stepChunkLine(cursor, chunk)) {
			// Consumed by stepChunkLine.
		}
		if (chunk.oldLines.length > 0 || chunk.newLines.length > 0) {
			chunks.push(chunk)
		}
	}
	return { kind: "update", path, movePath, chunks }
}

function parseNextHunk(cursor: PatchCursor): PatchHunk | undefined {
	const line = cursor.lines[cursor.idx] ?? ""
	cursor.idx += 1
	if (line.startsWith(ADD_PREFIX)) {
		return parseAddHunk(cursor, line.slice(ADD_PREFIX.length).trim())
	}
	if (line.startsWith(DELETE_PREFIX)) {
		return { kind: "delete", path: line.slice(DELETE_PREFIX.length).trim() }
	}
	if (line.startsWith(UPDATE_PREFIX)) {
		return parseUpdateHunk(cursor, line.slice(UPDATE_PREFIX.length).trim())
	}
	return undefined
}

/**
 * Parses a Codex freeform `apply_patch` payload into structured file hunks.
 *
 * Enforces the `*** Begin Patch` / `*** End Patch` envelope and supports add,
 * delete, update, and `*** Move to:` hunks without requiring JSON escaping.
 *
 * @throws {Error} When the required begin/end patch delimiters are missing.
 */
function parseApplyPatch(raw: string): PatchHunk[] {
	const cursor: PatchCursor = { lines: raw.replaceAll("\r\n", "\n").split("\n"), idx: 0 }
	while (cursor.idx < cursor.lines.length && cursor.lines[cursor.idx]?.trim().length === 0) {
		cursor.idx += 1
	}
	if (cursor.lines[cursor.idx]?.trim() !== BEGIN_PATCH) {
		throw new Error("Invalid apply_patch: missing '*** Begin Patch'")
	}
	cursor.idx += 1
	const hunks: PatchHunk[] = []
	while (cursor.idx < cursor.lines.length) {
		if ((cursor.lines[cursor.idx] ?? "").trim() === END_PATCH) {
			return hunks
		}
		const hunk = parseNextHunk(cursor)
		if (hunk !== undefined) {
			hunks.push(hunk)
		}
	}
	throw new Error("Invalid apply_patch: missing '*** End Patch'")
}

const LINE_MATCHERS: readonly ((left: string, right: string) => boolean)[] = [
	(left, right) => left === right,
	(left, right) => left.trimEnd() === right.trimEnd(),
	(left, right) => left.trim() === right.trim()
]

function seekSequence(lines: readonly string[], pattern: readonly string[], startIndex: number): number {
	if (pattern.length === 0) {
		return startIndex
	}
	for (const eq of LINE_MATCHERS) {
		for (let lineIdx = startIndex; lineIdx <= lines.length - pattern.length; lineIdx += 1) {
			if (pattern.every((pat, patIdx) => eq(lines[lineIdx + patIdx] ?? "", pat))) {
				return lineIdx
			}
		}
	}
	return -1
}

function applyChunksToContent(original: string, chunks: readonly UpdateChunk[], filePath: string): string {
	const hadTrailingNewline = original.endsWith("\n")
	const lines = (hadTrailingNewline ? original.slice(0, -1) : original).split("\n")
	let cursor = 0
	for (const chunk of chunks) {
		const foundAt = seekSequence(lines, chunk.oldLines, cursor)
		if (foundAt === -1) {
			throw new Error(`Failed to find expected context in ${filePath}`)
		}
		lines.splice(foundAt, chunk.oldLines.length, ...chunk.newLines)
		cursor = foundAt + chunk.newLines.length
	}
	return lines.join("\n") + (hadTrailingNewline || lines.length > 0 ? "\n" : "")
}

async function applySingleHunk(hunk: PatchHunk, env: HarnessToolEnvironment): Promise<string> {
	const targetPath = resolve(env.rootDir, hunk.path)
	if (hunk.kind === "add") {
		await env.writeFile(targetPath, hunk.contents)
		return `A ${hunk.path}`
	}
	if (hunk.kind === "delete") {
		await env.exec(`rm -f ${JSON.stringify(targetPath)}`)
		return `D ${hunk.path}`
	}
	const updated = applyChunksToContent(await env.readFile(targetPath), hunk.chunks, hunk.path)
	const destPath = hunk.movePath === undefined ? targetPath : resolve(env.rootDir, hunk.movePath)
	await env.writeFile(destPath, updated)
	if (hunk.movePath !== undefined && destPath !== targetPath) {
		await env.exec(`rm -f ${JSON.stringify(targetPath)}`)
	}
	return `M ${hunk.movePath ?? hunk.path}`
}

/**
 * Parses and applies a Codex freeform patch against `HarnessToolEnvironment`.
 *
 * Matches context lines with exact, right-trimmed, and trimmed fallbacks so
 * minor whitespace drift in model-generated hunks still applies cleanly.
 *
 * @throws {Error} When the patch is malformed or an update hunk's context is not found.
 */
async function executeApplyPatch(rawPatch: string, env: HarnessToolEnvironment): Promise<string> {
	const summary: string[] = []
	for (const hunk of parseApplyPatch(rawPatch)) {
		summary.push(await applySingleHunk(hunk, env))
	}
	return `Success. Updated the following files:\n${summary.join("\n")}`
}

export { executeApplyPatch }
