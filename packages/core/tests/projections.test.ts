import { describe, expect, it } from "vitest"

import { compileHandoffContext, pairTools } from "#/projections.ts"
import type { ResponsePart } from "#/schemas/parts.ts"
import { ThreadItemSchema, type ThreadItem } from "#/schemas/thread-items.ts"

const SAMPLE_ITEMS: ThreadItem[] = [
	{
		kind: "request",
		id: "req-1",
		seq: 1,
		deliveryMode: "follow_up",
		source: { kind: "user", actorUserId: "u1" },
		parts: [{ partKind: "user-prompt", text: "List files in /vault" }]
	},
	{
		kind: "response",
		id: "res-1",
		seq: 2,
		harnessId: "claude",
		state: "complete",
		parts: [
			{ partKind: "thinking", partKey: "th-1", content: "secret claude thoughts", harnessId: "claude" },
			{
				partKind: "harness-tool-call",
				partKey: "tc-1",
				callId: "c1",
				toolKind: { kind: "shell", command: "ls /vault" },
				rawName: "bash",
				rawArgs: { command: "ls /vault" }
			},
			{ partKind: "harness-tool-return", partKey: "tr-1", callId: "c1", content: "notes.md" },
			{ partKind: "text", partKey: "tx-1", content: "There is notes.md." }
		]
	},
	{
		kind: "request",
		id: "req-2",
		seq: 3,
		deliveryMode: "follow_up",
		source: { kind: "user", actorUserId: "u1" },
		parts: [{ partKind: "user-prompt", text: "Now summarize it" }]
	},
	{
		kind: "response",
		id: "res-2",
		seq: 4,
		harnessId: "pi",
		state: "complete",
		parts: [{ partKind: "text", partKey: "tx-2", content: "Summary from pi." }]
	}
]

describe("pairTools", () => {
	it("pairs tool calls with returns and attaches ephemeral progress chunks", () => {
		const parts: ResponsePart[] = [
			{ partKind: "thinking", partKey: "t0", content: "hmm", harnessId: "claude" },
			{
				partKind: "harness-tool-call",
				partKey: "c0",
				callId: "call-1",
				toolKind: { kind: "shell", command: "ls -la" },
				rawName: "bash",
				rawArgs: { command: "ls -la" }
			},
			{
				partKind: "harness-tool-return",
				partKey: "r0",
				callId: "call-1",
				content: "README.md\n",
				isError: false,
				durationMs: 12
			},
			{ partKind: "text", partKey: "x0", content: "Found README.md" }
		]

		const progress = new Map<string, string[]>([["call-1", ["README.md\n"]]])
		const entries = pairTools(parts, progress)

		expect(entries).toHaveLength(3)
		expect(entries[0]).toEqual({ entryKind: "thinking", partKey: "t0", content: "hmm", harnessId: "claude" })
		expect(entries[1]).toEqual({
			entryKind: "tool",
			partKey: "c0",
			tool: {
				callId: "call-1",
				toolKind: { kind: "shell", command: "ls -la" },
				rawName: "bash",
				rawArgs: { command: "ls -la" },
				result: { content: "README.md\n", isError: false, durationMs: 12 },
				progressChunks: ["README.md\n"]
			}
		})
		expect(entries[2]).toEqual({ entryKind: "text", partKey: "x0", content: "Found README.md" })
	})
})

describe("compileHandoffContext", () => {
	it("validates canonical thread items with Zod v4", () => {
		for (const item of SAMPLE_ITEMS) {
			expect(ThreadItemSchema.parse(item)).toEqual(item)
		}
	})

	it("projects full chronological history without foreign thinking on first cross-harness switch", () => {
		const handoff = compileHandoffContext(SAMPLE_ITEMS.slice(0, 2), "pi", false)
		expect(handoff).toBeDefined()
		expect(handoff?.fromHarnesses).toEqual(["claude"])
		expect(handoff?.content).toContain('<cantos:handoff_context mode="full" from="claude">')
		expect(handoff?.content).toContain("List files in /vault")
		expect(handoff?.content).toContain("[tool_call name=bash callId=c1]")
		expect(handoff?.content).toContain("There is notes.md.")
		expect(handoff?.content).not.toContain("secret claude thoughts")
	})

	it("projects only delta turns when switching back to a harness with an existing native session", () => {
		const handoff = compileHandoffContext(SAMPLE_ITEMS, "claude", true)
		expect(handoff).toBeDefined()
		expect(handoff?.fromHarnesses).toEqual(["pi"])
		expect(handoff?.content).toContain('<cantos:handoff_context mode="delta" from="pi">')
		expect(handoff?.content).toContain("Now summarize it")
		expect(handoff?.content).toContain("Summary from pi.")
		expect(handoff?.content).not.toContain("List files in /vault")
	})

	it("returns undefined when continuing on the same harness with no foreign turns", () => {
		const handoff = compileHandoffContext(SAMPLE_ITEMS.slice(0, 2), "claude", true)
		expect(handoff).toBeUndefined()
	})
})
