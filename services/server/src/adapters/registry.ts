import type { HarnessAdapter, HarnessId } from "@cantos/core"

/** Lookup registry mapping HarnessId values to concrete HarnessAdapter instances. */
class AdapterRegistry {
	private readonly adapters = new Map<HarnessId, HarnessAdapter>()

	constructor(initial: readonly HarnessAdapter[] = []) {
		for (const adapter of initial) {
			this.adapters.set(adapter.id, adapter)
		}
	}

	register(adapter: HarnessAdapter): void {
		this.adapters.set(adapter.id, adapter)
	}

	get(harnessId: HarnessId): HarnessAdapter {
		const adapter = this.adapters.get(harnessId)
		if (adapter === undefined) {
			throw new Error(`No harness adapter registered for "${harnessId}"`)
		}
		return adapter
	}

	listIds(): HarnessId[] {
		return [...this.adapters.keys()]
	}
}

export { AdapterRegistry }
