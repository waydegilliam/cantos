import { resolve } from "node:path"

import type { HarnessToolEnvironment } from "@cantos/core"

interface UpdateChunk {
	oldLines: string[]
	newLines: string[]
	isEndOfFile: boolean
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

/** Parses a Codex freeform apply_patch payload into structured file hunks. */
function parseApplyPatch(raw: string): PatchHunk[] {
	const lines = raw.replaceAll("\r\n", "\n").split("\n")
	let idx = 0
	while (idx < lines.length && lines[idx]?.trim().length === 0) {
		idx += 1
	}
	if (lines[idx]?.trim() !== BEGIN_PATCH) {
		throw new Error("Invalid apply_patch: missing '*** Begin Patch'")
	}
	idx += 1

	const hunks: PatchHunk[] = []
	while (idx < lines.length) {
		const line = lines[idx] ?? ""
		if (line.trim() === END_PATCH) {
			return hunks
		}
		if (line.startsWith(ADD_PREFIX)) {
			const path = line.slice(ADD_PREFIX.length).trim()
			idx += 1
			const addedLines: string[] = []
			while (idx < lines.length && !(lines[idx] ?? "").startsWith("*** ")) {
				const bodyLine = lines[idx] ?? ""
				if (bodyLine.startsWith("+")) {
					addedLines.push(bodyLine.slice(1))
				}
				idx += 1
			}
			hunks.push({ kind: "add", path, contents: addedLines.join("\n") + (addedLines.length > 0 ? "\n" : "") })
			continue
		}
		if (line.startsWith(DELETE_PREFIX)) {
			hunks.push({ kind: "delete", path: line.slice(DELETE_PREFIX.length).trim() })
			idx += 1
			continue
		}
		if (line.startsWith(UPDATE_PREFIX)) {
			const path = line.slice(UPDATE_PREFIX.length).trim()
			idx += 1
			let movePath: string | undefined
			if ((lines[idx] ?? "").startsWith(MOVE_PREFIX)) {
				movePath = (lines[idx] ?? "").slice(MOVE_PREFIX.length).trim()
				idx += 1
			}
			const chunks: UpdateChunk[] = []
			while (idx < lines.length && !(lines[idx] ?? "").startsWith("*** ")) {
				const header = lines[idx] ?? ""
				if (header.startsWith("@@")) {
					idx += 1
				}
				const oldLines: string[] = []
				const newLines: string[] = []
				let isEndOfFile = false
				while (idx < lines.length) {
					const hunkLine = lines[idx] ?? ""
					if (hunkLine.startsWith("*** ") || hunkLine.startsWith("@@")) {
						break
					}
					if (hunkLine === "*** End of File") {
						isEndOfFile = true
						idx += 1
						break
					}
					if (hunkLine.startsWith("+")) {
						newLines.push(hunkLine.slice(1))
					} else if (hunkLine.startsWith("-")) {
						oldLines.push(hunkLine.slice(1))
					} else if (hunkLine.startsWith(" ")) {
						const text = hunkLine.slice(1)
						oldLines.push(text)
						newLines.push(text)
					} else if (hunkLine.length === 0) {
						oldLines.push("")
						newLines.push("")
					}
					idx += 1
				}
				if (oldLines.length > 0 || newLines.length > 0) {
					chunks.push({ oldLines, newLines, isEndOfFile })
				}
			}
			hunks.push({ kind: "update", path, movePath, chunks })
			continue
		}
		idx += 1
	}

	throw new Error("Invalid apply_patch: missing '*** End Patch'")
}

function seekSequence(lines: readonly string[], pattern: readonly string[], startIndex: number): number {
	if (pattern.length === 0) {
		return startIndex
	}
	const matchers: ((left: string, right: string) => boolean)[] = [
		(left, right) => left === right,
		(left, right) => left.trimEnd() === right.trimEnd(),
		(left, right) => left.trim() === right.trim()
	]
	for (const eq of matchers) {
		for (let lineIdx = startIndex; lineIdx <= lines.length - pattern.length; lineIdx += 1) {
			let matched = true
			for (let patIdx = 0; patIdx < pattern.length; patIdx += 1) {
				if (!eq(lines[lineIdx + patIdx] ?? "", pattern[patIdx] ?? "")) {
					matched = false
					break
				}
			}
			if (matched) {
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

/** Parses and applies a Codex freeform patch against HarnessToolEnvironment. */
async function executeApplyPatch(rawPatch: string, env: HarnessToolEnvironment): Promise<string> {
	const hunks = parseApplyPatch(rawPatch)
	const summary: string[] = []

	for (const hunk of hunks) {
		const targetPath = resolve(env.rootDir, hunk.path)
		if (hunk.kind === "add") {
			await env.writeFile(targetPath, hunk.contents)
			summary.push(`A ${hunk.path}`)
		} else if (hunk.kind === "delete") {
			await env.exec(`rm -f ${JSON.stringify(targetPath)}`)
			summary.push(`D ${hunk.path}`)
		} else {
			const original = await env.readFile(targetPath)
			const updated = applyChunksToContent(original, hunk.chunks, hunk.path)
			const destPath = hunk.movePath === undefined ? targetPath : resolve(env.rootDir, hunk.movePath)
			await env.writeFile(destPath, updated)
			if (hunk.movePath !== undefined && destPath !== targetPath) {
				await env.exec(`rm -f ${JSON.stringify(targetPath)}`)
			}
			summary.push(`M ${hunk.movePath ?? hunk.path}`)
		}
	}

	return `Success. Updated the following files:\n${summary.join("\n")}`
}

export { executeApplyPatch, parseApplyPatch }
export type { PatchHunk, UpdateChunk }
