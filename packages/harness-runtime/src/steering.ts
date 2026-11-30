import type { TurnRequest } from "@cantos/core"

interface ActiveRun {
	controller: AbortController
	steers: TurnRequest[]
}

/** Tracks active turn AbortControllers and mid-turn steering queues per runId. */
class RunControlRegistry {
	readonly #runs = new Map<string, ActiveRun>()

	register(runId: string, parentSignal: AbortSignal): AbortSignal {
		const controller = new AbortController()
		if (parentSignal.aborted) {
			controller.abort(parentSignal.reason)
		} else {
			parentSignal.addEventListener("abort", () => controller.abort(parentSignal.reason), { once: true })
		}
		this.#runs.set(runId, { controller, steers: [] })
		return controller.signal
	}

	unregister(runId: string): void {
		this.#runs.delete(runId)
	}

	steer(runId: string, request: TurnRequest): void {
		const active = this.#runs.get(runId)
		if (active === undefined) {
			throw new Error(`Cannot steer unknown or completed run ${runId}`)
		}
		active.steers.push(request)
	}

	drainSteers(runId: string): TurnRequest[] {
		const active = this.#runs.get(runId)
		if (active === undefined || active.steers.length === 0) {
			return []
		}
		return active.steers.splice(0)
	}

	interrupt(runId: string): void {
		const active = this.#runs.get(runId)
		if (active !== undefined) {
			active.controller.abort(new Error("Interrupted"))
		}
	}
}

/** Extracts plain text from a canonical TurnRequest's parts. */
function extractRequestText(request: TurnRequest): string {
	const chunks: string[] = []
	for (const part of request.parts) {
		if (part.partKind === "user-prompt") {
			chunks.push(part.text)
		} else if (part.partKind === "handoff-context") {
			chunks.push(part.content)
		} else {
			chunks.push(`[attachment: ${part.name ?? part.uri} (${part.mediaType})]`)
		}
	}
	return chunks.join("\n\n")
}

export { extractRequestText, RunControlRegistry }
