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

type StartCommandResult = { completed: true; result: HarnessToolExecResult } | { completed: false; taskId: string }

interface RunWithYieldOptions {
	cwd?: string
	timeoutMs?: number
	yieldAfterMs?: number
	forceBackground?: boolean
}

const DEFAULT_MAX_COMPLETED_TASKS = 100

/**
 * Tracks backgrounded shell commands over `HarnessToolEnvironment`.
 *
 * Emulated harnesses cannot hand off child processes to an external CLI daemon,
 * so this registry holds running task state and bounded completed output
 * in-process per adapter instance.
 */
class BackgroundTaskRegistry {
	readonly #tasks = new Map<string, BackgroundTaskInfo>()
	readonly #completedIds: string[] = []
	readonly #maxCompletedTasks: number
	#nextId = 1

	constructor(maxCompletedTasks = DEFAULT_MAX_COMPLETED_TASKS) {
		if (!Number.isInteger(maxCompletedTasks) || maxCompletedTasks < 0) {
			throw new RangeError("maxCompletedTasks must be a non-negative integer")
		}
		this.#maxCompletedTasks = maxCompletedTasks
	}

	/**
	 * Runs a shell command in `env` and either returns its result inline or yields
	 * early with a `taskId` while the command continues in the background.
	 *
	 * Both Claude's `Bash` (`run_in_background`) and Codex's `exec_command`
	 * (`yield_time_ms`) need long-running commands (e.g. dev servers, slow builds)
	 * to hand control back to the model instead of blocking the entire turn.
	 *
	 * @param opts.yieldAfterMs - Max time to wait before returning `{ completed: false, taskId }`; `<= 0` yields immediately.
	 * @param opts.forceBackground - Immediately background the command without waiting.
	 */
	async runWithYield(
		env: HarnessToolEnvironment,
		command: string,
		opts: RunWithYieldOptions = {}
	): Promise<StartCommandResult> {
		const execPromise = env
			.exec(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
			.catch((error: unknown): HarnessToolExecResult => ({
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				exitCode: 1
			}))

		const shouldYieldImmediately =
			opts.forceBackground === true || (opts.yieldAfterMs !== undefined && opts.yieldAfterMs <= 0)

		if (!shouldYieldImmediately) {
			if (opts.yieldAfterMs === undefined) {
				return { completed: true, result: await execPromise }
			}
			const ac = new AbortController()
			try {
				const result = await Promise.race([
					execPromise,
					delay(opts.yieldAfterMs, undefined, { signal: ac.signal })
				])
				if (result !== undefined) {
					return { completed: true, result }
				}
			} finally {
				ac.abort()
			}
		}

		const info: BackgroundTaskInfo = {
			id: `task_${this.#nextId}`,
			status: "running",
			stdout: "",
			stderr: ""
		}
		this.#nextId += 1
		this.#tasks.set(info.id, info)
		void execPromise.then((result) => {
			info.status = result.exitCode === 0 ? "completed" : "failed"
			info.stdout = result.stdout
			info.stderr = result.stderr
			info.exitCode = result.exitCode
			this.#recordCompletion(info.id)
		})
		return { completed: false, taskId: info.id }
	}

	get(taskId: string): BackgroundTaskInfo | undefined {
		const task = this.#tasks.get(taskId)
		return task === undefined ? undefined : { ...task }
	}

	#recordCompletion(taskId: string): void {
		this.#completedIds.push(taskId)
		while (this.#completedIds.length > this.#maxCompletedTasks) {
			const oldest = this.#completedIds.shift()
			if (oldest !== undefined) {
				this.#tasks.delete(oldest)
			}
		}
	}
}

export { BackgroundTaskRegistry }
