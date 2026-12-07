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

function recordTaskError(info: BackgroundTaskInfo, error: unknown): HarnessToolExecResult {
	const message = error instanceof Error ? error.message : String(error)
	return recordTaskResult(info, { stdout: "", stderr: message, exitCode: 1 })
}

async function raceWithYield(
	execPromise: Promise<HarnessToolExecResult>,
	yieldMs: number
): Promise<{ kind: "done"; result: HarnessToolExecResult } | { kind: "yield" }> {
	const holder: { timer?: ReturnType<typeof setTimeout> } = {}
	try {
		return await Promise.race([
			execPromise.then((result) => ({ kind: "done" as const, result })),
			new Promise<{ kind: "yield" }>((resolve) => {
				holder.timer = setTimeout(() => resolve({ kind: "yield" }), yieldMs)
			})
		])
	} finally {
		if (holder.timer !== undefined) {
			clearTimeout(holder.timer)
		}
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

	#notifyOnFinish(info: BackgroundTaskInfo, execPromise: Promise<HarnessToolExecResult>): void {
		void execPromise.then((res) => {
			if (info.status !== "killed") {
				this.#notifications.push({
					taskId: info.id,
					kind: "command",
					summary: `Background command ${info.id} exited with code ${res.exitCode}`
				})
			}
		})
	}

	#createCommandTask(command: string): BackgroundTaskInfo {
		const id = `task_${this.#nextId}`
		this.#nextId += 1
		const info: BackgroundTaskInfo = {
			id,
			kind: "command",
			label: command,
			status: "running",
			startedAt: new Date().toISOString(),
			stdout: "",
			stderr: ""
		}
		this.#tasks.set(id, info)
		return info
	}

	async #settleWithYield(
		info: BackgroundTaskInfo,
		execPromise: Promise<HarnessToolExecResult>,
		yieldAfterMs?: number
	): Promise<StartCommandResult> {
		if (yieldAfterMs === undefined || yieldAfterMs <= 0) {
			return { completed: true, taskId: info.id, result: await execPromise }
		}
		const outcome = await raceWithYield(execPromise, yieldAfterMs)
		if (outcome.kind === "done") {
			return { completed: true, taskId: info.id, result: outcome.result }
		}
		this.#notifyOnFinish(info, execPromise)
		return { completed: false, taskId: info.id }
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
	runWithYield(
		env: HarnessToolEnvironment,
		command: string,
		opts: { cwd?: string; timeoutMs?: number; yieldAfterMs?: number; forceBackground?: boolean } = {}
	): Promise<StartCommandResult> {
		const info = this.#createCommandTask(command)
		const execPromise = env
			.exec(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
			.then((result) => recordTaskResult(info, result))
			.catch((error: unknown) => recordTaskError(info, error))

		if (opts.forceBackground === true) {
			this.#notifyOnFinish(info, execPromise)
			return Promise.resolve({ completed: false, taskId: info.id })
		}
		return this.#settleWithYield(info, execPromise, opts.yieldAfterMs)
	}

	scheduleTimer(durationSeconds: number, prompt: string): string {
		const id = `timer_${this.#nextId}`
		this.#nextId += 1
		const info: BackgroundTaskInfo = {
			id,
			kind: "timer",
			label: prompt,
			status: "running",
			startedAt: new Date().toISOString(),
			stdout: "",
			stderr: ""
		}
		this.#tasks.set(id, info)

		const timer = setTimeout(
			() => {
				this.#timers.delete(id)
				if (info.status === "running") {
					info.status = "completed"
					info.completedAt = new Date().toISOString()
					info.stdout = prompt
					this.#notifications.push({ taskId: id, kind: "timer", summary: prompt })
				}
			},
			Math.max(0, durationSeconds * 1000)
		)

		this.#timers.set(id, timer)
		return id
	}

	list(): BackgroundTaskInfo[] {
		const out: BackgroundTaskInfo[] = []
		for (const task of this.#tasks.values()) {
			out.push({ ...task })
		}
		return out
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
		const timer = this.#timers.get(taskId)
		if (timer !== undefined) {
			clearTimeout(timer)
			this.#timers.delete(taskId)
		}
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
		const now = new Date().toISOString()
		for (const task of this.#tasks.values()) {
			if (task.status === "running") {
				task.status = "killed"
				task.completedAt = now
			}
		}
		for (const timer of this.#timers.values()) {
			clearTimeout(timer)
		}
		this.#timers.clear()
		this.#tasks.clear()
		this.#notifications.length = 0
	}
}

export { BackgroundTaskRegistry }
export type { BackgroundNotification, BackgroundTaskInfo, StartCommandResult }
