import { Absurd, type TaskContext } from "absurd-sdk"
import { randomUUID } from "node:crypto"
import type { Pool } from "pg"

import { executeTurnPipeline, type RunTurnParams, type TurnExecutionDeps, type TurnJobResult } from "./run-turn.ts"

/** Queue abstraction for scheduling and draining durable turn runs. */
interface TurnScheduler {
	enqueueTurn: (params: RunTurnParams) => Promise<{ taskId: string }>
	close: () => Promise<void>
}

/** Creates a durable Postgres-backed Absurd task scheduler and worker for turn execution. */
async function createAbsurdTurnScheduler(options: {
	pool: Pool
	queueName: string
	deps: TurnExecutionDeps
	concurrency?: number
}): Promise<TurnScheduler> {
	const absurd = new Absurd({ db: options.pool, queueName: options.queueName })

	absurd.registerTask<RunTurnParams, TurnJobResult>(
		{ name: "run-turn", queue: options.queueName, defaultMaxAttempts: 3 },
		(params, ctx: TaskContext) => executeTurnPipeline(params, options.deps, ctx)
	)

	const worker = await absurd.startWorker({
		concurrency: options.concurrency ?? 8,
		claimTimeout: 300,
		pollInterval: 0.2,
		fatalOnLeaseTimeout: false
	})

	return {
		async enqueueTurn(params) {
			const spawned = await absurd.spawn("run-turn", params, {
				queue: options.queueName,
				idempotencyKey: `turn:${params.requestId}`
			})
			return { taskId: spawned.taskID }
		},
		async close() {
			await worker.close()
			await absurd.close()
		}
	}
}

/** Creates an in-process TurnScheduler that executes turns directly without Postgres/Absurd. */
function createInlineTurnScheduler(deps: TurnExecutionDeps): TurnScheduler {
	const inFlight = new Set<Promise<unknown>>()

	return {
		enqueueTurn(params) {
			const taskId = `inline_${randomUUID().replaceAll("-", "").slice(0, 12)}`
			const run = executeTurnPipeline(params, deps).finally(() => {
				inFlight.delete(run)
			})
			inFlight.add(run)
			return Promise.resolve({ taskId })
		},
		async close() {
			await Promise.allSettled(inFlight)
		}
	}
}

export { createAbsurdTurnScheduler, createInlineTurnScheduler }
export type { TurnScheduler }
