import { setTimeout as delay } from "node:timers/promises"

import type { HarnessToolEnvironment, HarnessToolExecResult } from "@cantos/core"

/** Status snapshot of a backgrounded shell command. */
interface BackgroundTaskInfo {
	id: string
	status: "running" | "completed" | "failed"
	stdout: string
	stderr: string
	exitCode?: number
}

interface StartCommandResult {
	completed: boolean
	taskId: string
	result?: HarnessToolExecResult
}

/**
 * Tracks backgrounded shell commands over `HarnessToolEnvironment`.
 *
 * Emulated harnesses cannot hand off child processes to an external CLI daemon,
 * so this registry holds running task state and captures output in-process per
 * adapter instance.
 */
class BackgroundTaskRegistry {
	readonly #tasks = new Map<string, BackgroundTaskInfo>()
	#nextId = 1

	/**
	 * Runs a shell command in `env` and either returns its result inline or yields
	 * early with a `taskId` while the command continues in the background.
	 *
	 * Both Claude's `Bash` (`run_in_background`) and Codex's `exec_command`
	 * (`yield_time_ms`) need long-running commands (e.g. dev servers, slow builds)
	 * to hand control back to the model instead of blocking the entire turn.
	 *
	 * @param opts.yieldAfterMs - Max time to wait before returning `{ completed: false, taskId }`.
	 * @param opts.forceBackground - Immediately background the command without waiting.
	 */
	async runWithYield(
		env: HarnessToolEnvironment,
		command: string,
		opts: { cwd?: string; timeoutMs?: number; yieldAfterMs?: number; forceBackground?: boolean } = {}
	): Promise<StartCommandResult> {
		const info: BackgroundTaskInfo = {
			id: `task_${this.#nextId}`,
			status: "running",
			stdout: "",
			stderr: ""
		}
		this.#nextId += 1
		this.#tasks.set(info.id, info)

		const execPromise = env
			.exec(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
			.catch((error: unknown): HarnessToolExecResult => ({
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				exitCode: 1
			}))
			.then((result) => {
				info.status = result.exitCode === 0 ? "completed" : "failed"
				info.stdout = result.stdout
				info.stderr = result.stderr
				info.exitCode = result.exitCode
				return result
			})

		if (opts.forceBackground !== true) {
			if (opts.yieldAfterMs === undefined || opts.yieldAfterMs <= 0) {
				return { completed: true, taskId: info.id, result: await execPromise }
			}
			const ac = new AbortController()
			try {
				const result = await Promise.race([
					execPromise,
					delay(opts.yieldAfterMs, undefined, { signal: ac.signal })
				])
				if (result !== undefined) {
					return { completed: true, taskId: info.id, result }
				}
			} finally {
				ac.abort()
			}
		}

		return { completed: false, taskId: info.id }
	}

	get(taskId: string): BackgroundTaskInfo | undefined {
		const task = this.#tasks.get(taskId)
		return task === undefined ? undefined : { ...task }
	}
}

export { BackgroundTaskRegistry }
