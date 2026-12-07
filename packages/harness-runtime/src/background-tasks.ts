import { setTimeout as delay } from "node:timers/promises"

import type { HarnessToolEnvironment, HarnessToolExecResult } from "@cantos/core"

/** Status snapshot of a background command or scheduled timer. */
interface BackgroundTaskInfo {
	id: string
	kind: "command" | "timer"
	label: string
	status: "running" | "completed" | "failed" | "killed"
	startedAt: string
	completedAt?: string
	stdout: string
	stderr: string
	exitCode?: number
}

/** Notification emitted when a background command or timer finishes. */
interface BackgroundNotification {
	taskId: string
	kind: "command" | "timer"
	summary: string
}

interface StartCommandResult {
	completed: boolean
	taskId: string
	result?: HarnessToolExecResult
}

function recordTaskResult(info: BackgroundTaskInfo, result: HarnessToolExecResult): HarnessToolExecResult {
	if (info.status === "running") {
		info.status = result.exitCode === 0 ? "completed" : "failed"
		info.completedAt = new Date().toISOString()
		info.stdout = result.stdout
		info.stderr = result.stderr
		info.exitCode = result.exitCode
	}
	return result
}

async function raceWithYield(
	execPromise: Promise<HarnessToolExecResult>,
	yieldMs: number
): Promise<HarnessToolExecResult | undefined> {
	const ac = new AbortController()
	try {
		return await Promise.race([execPromise, delay(yieldMs, undefined, { signal: ac.signal })])
	} finally {
		ac.abort()
	}
}

/**
 * Tracks backgrounded shell commands and one-shot timers over `HarnessToolEnvironment`.
 *
 * Emulated harnesses cannot hand off child processes to an external CLI daemon,
 * so this registry holds running task state, captures output, and queues
 * completion notifications in-process per adapter instance.
 */
class BackgroundTaskRegistry {
	readonly #tasks = new Map<string, BackgroundTaskInfo>()
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
	readonly #notifications: BackgroundNotification[] = []
	#nextId = 1

	#createTask(kind: BackgroundTaskInfo["kind"], label: string): BackgroundTaskInfo {
		const prefix = kind === "command" ? "task" : "timer"
		const info: BackgroundTaskInfo = {
			id: `${prefix}_${this.#nextId}`,
			kind,
			label,
			status: "running",
			startedAt: new Date().toISOString(),
			stdout: "",
			stderr: ""
		}
		this.#nextId += 1
		this.#tasks.set(info.id, info)
		return info
	}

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
		const info = this.#createTask("command", command)
		const execPromise = env
			.exec(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
			.catch((error: unknown): HarnessToolExecResult => ({
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				exitCode: 1
			}))
			.then((result) => recordTaskResult(info, result))

		if (opts.forceBackground !== true) {
			const result =
				opts.yieldAfterMs !== undefined && opts.yieldAfterMs > 0
					? await raceWithYield(execPromise, opts.yieldAfterMs)
					: await execPromise
			if (result !== undefined) {
				return { completed: true, taskId: info.id, result }
			}
		}

		void execPromise.then((res) => {
			if (info.status !== "killed") {
				this.#notifications.push({
					taskId: info.id,
					kind: "command",
					summary: `Background command ${info.id} exited with code ${res.exitCode}`
				})
			}
		})
		return { completed: false, taskId: info.id }
	}

	scheduleTimer(durationSeconds: number, prompt: string): string {
		const info = this.#createTask("timer", prompt)
		const timer = setTimeout(
			() => {
				this.#timers.delete(info.id)
				if (info.status === "running") {
					info.status = "completed"
					info.completedAt = new Date().toISOString()
					info.stdout = prompt
					this.#notifications.push({ taskId: info.id, kind: "timer", summary: prompt })
				}
			},
			Math.max(0, durationSeconds * 1000)
		)
		this.#timers.set(info.id, timer)
		return info.id
	}

	list(): BackgroundTaskInfo[] {
		return Array.from(this.#tasks.values(), (task) => ({ ...task }))
	}

	get(taskId: string): BackgroundTaskInfo | undefined {
		const task = this.#tasks.get(taskId)
		return task === undefined ? undefined : { ...task }
	}

	/**
	 * Cancels a scheduled timer or marks a running background command as killed.
	 *
	 * Clears timers immediately and suppresses any subsequent completion
	 * notification for killed commands (note: `HarnessToolEnvironment.exec` does
	 * not yet accept an `AbortSignal`, so the underlying child process is not signaled).
	 */
	kill(taskId: string): boolean {
		const task = this.#tasks.get(taskId)
		if (task === undefined || task.status !== "running") {
			return false
		}
		clearTimeout(this.#timers.get(taskId))
		this.#timers.delete(taskId)
		task.status = "killed"
		task.completedAt = new Date().toISOString()
		return true
	}

	drainNotifications(): BackgroundNotification[] {
		return this.#notifications.splice(0)
	}

	pendingCounts(): { backgroundTasks: number; scheduledWakeups: number } {
		let backgroundTasks = 0
		let scheduledWakeups = 0
		for (const task of this.#tasks.values()) {
			if (task.status === "running") {
				if (task.kind === "command") {
					backgroundTasks += 1
				} else {
					scheduledWakeups += 1
				}
			}
		}
		return { backgroundTasks, scheduledWakeups }
	}

	clearAll(): void {
		for (const id of this.#tasks.keys()) {
			this.kill(id)
		}
		this.#tasks.clear()
		this.#notifications.length = 0
	}
}

export { BackgroundTaskRegistry }
export type { BackgroundNotification, BackgroundTaskInfo, StartCommandResult }
