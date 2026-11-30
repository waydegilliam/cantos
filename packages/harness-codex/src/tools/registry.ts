import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { VirtualToolEnvironment } from "@cantos/core"
import type { BackgroundTaskRegistry } from "@cantos/harness-runtime"

import type { CodexToolDef } from "#/client/responses.ts"
import { executeApplyPatch } from "#/tools/apply-patch.ts"

const APPLY_PATCH_LARK_PATH = fileURLToPath(new URL("../../tools/apply_patch.lark", import.meta.url))
let cachedLarkGrammar: string | undefined

function loadApplyPatchGrammar(): string {
	cachedLarkGrammar ??= readFileSync(APPLY_PATCH_LARK_PATH, "utf8")
	return cachedLarkGrammar
}

/** Returns Codex's standard direct native tool declarations (including freeform Lark apply_patch). */
function getNativeCodexTools(): CodexToolDef[] {
	return [
		{
			type: "function",
			name: "exec_command",
			description: "Runs a command in a PTY, returning output or a session ID for ongoing interaction.",
			parameters: {
				type: "object",
				properties: {
					cmd: { type: "string", description: "Shell command to execute." },
					workdir: {
						type: "string",
						description: "Working directory for the command. Defaults to the turn cwd."
					},
					yield_time_ms: {
						type: "number",
						description: "Wait before yielding output. Defaults to 10000 ms."
					},
					max_output_tokens: { type: "number", description: "Output token budget. Defaults to 10000 tokens." }
				},
				required: ["cmd"],
				additionalProperties: false
			}
		},
		{
			type: "function",
			name: "write_stdin",
			description: "Writes characters to an existing unified exec session and returns recent output.",
			parameters: {
				type: "object",
				properties: {
					session_id: { type: "string", description: "Session ID returned by exec_command." },
					chars: { type: "string", description: "Characters to write to stdin." },
					yield_time_ms: { type: "number", description: "Wait before yielding output." }
				},
				required: ["session_id"],
				additionalProperties: false
			}
		},
		{
			type: "custom",
			name: "apply_patch",
			description:
				"The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
			format: {
				type: "grammar",
				syntax: "lark",
				definition: loadApplyPatchGrammar()
			}
		},
		{
			type: "function",
			name: "update_plan",
			description:
				"Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.",
			parameters: {
				type: "object",
				properties: {
					explanation: { type: "string" },
					plan: {
						type: "array",
						items: {
							type: "object",
							properties: {
								step: { type: "string" },
								status: { type: "string", enum: ["pending", "in_progress", "completed"] }
							},
							required: ["step", "status"],
							additionalProperties: false
						}
					}
				},
				required: ["plan"],
				additionalProperties: false
			}
		},
		{
			type: "function",
			name: "view_image",
			description: "View a local image from the filesystem.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Local filesystem path to an image file." }
				},
				required: ["path"],
				additionalProperties: false
			}
		}
	]
}

interface CodexToolExecResult {
	output: string
	isError: boolean
}

function parseJsonObject(raw: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(raw)
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {}
	} catch {
		return {}
	}
}

/** Executes a native Codex tool call against VirtualToolEnvironment and BackgroundTaskRegistry. */
async function executeCodexTool(
	name: string,
	rawInput: string,
	env: VirtualToolEnvironment,
	tasks: BackgroundTaskRegistry
): Promise<CodexToolExecResult> {
	try {
		if (name === "apply_patch") {
			const result = await executeApplyPatch(rawInput, env)
			return { output: result, isError: false }
		}

		const args = parseJsonObject(rawInput)
		if (name === "exec_command") {
			const cmd = typeof args.cmd === "string" ? args.cmd : ""
			if (cmd.trim().length === 0) {
				return { output: "Error: exec_command requires cmd", isError: true }
			}
			const workdir = typeof args.workdir === "string" ? resolve(env.rootDir, args.workdir) : env.rootDir
			const yieldMs = typeof args.yield_time_ms === "number" ? args.yield_time_ms : 10_000
			const started = await tasks.runWithYield(env, cmd, { cwd: workdir, yieldAfterMs: yieldMs })
			if (!started.completed || started.result === undefined) {
				return {
					output: JSON.stringify({
						session_id: started.taskId,
						status: "running",
						output: `Command still running as session ${started.taskId}`
					}),
					isError: false
				}
			}
			const { stdout, stderr, exitCode } = started.result
			return {
				output: JSON.stringify({
					exit_code: exitCode,
					output: [stdout, stderr].filter((part) => part.length > 0).join("\n")
				}),
				isError: exitCode !== 0
			}
		}

		if (name === "write_stdin") {
			const sessionId = typeof args.session_id === "string" ? args.session_id : ""
			const info = tasks.get(sessionId)
			if (info === undefined) {
				return { output: `Unknown session_id: ${sessionId}`, isError: true }
			}
			return {
				output: JSON.stringify({
					session_id: sessionId,
					status: info.status,
					exit_code: info.exitCode,
					output: [info.stdout, info.stderr].filter((part) => part.length > 0).join("\n")
				}),
				isError: false
			}
		}

		if (name === "update_plan") {
			return { output: "Plan updated", isError: false }
		}

		if (name === "view_image") {
			const filePath = typeof args.path === "string" ? resolve(env.rootDir, args.path) : ""
			return { output: `Attached image metadata for ${filePath}`, isError: false }
		}

		return { output: `Unsupported Codex tool: ${name}`, isError: true }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { output: `Error executing ${name}: ${message}`, isError: true }
	}
}

export { executeCodexTool, getNativeCodexTools, loadApplyPatchGrammar }
export type { CodexToolExecResult }
