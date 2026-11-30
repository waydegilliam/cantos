/** Pluggable store for provider-native conversation state keyed by nativeSessionId. */
interface NativeSessionStore<TState> {
	load: (sessionId: string) => Promise<TState | undefined>
	save: (sessionId: string, state: TState) => Promise<void>
	delete: (sessionId: string) => Promise<void>
}

/** Default in-memory session store for tests and single-process runs. */
class InMemorySessionStore<TState> implements NativeSessionStore<TState> {
	readonly #sessions = new Map<string, TState>()

	load(sessionId: string): Promise<TState | undefined> {
		const found = this.#sessions.get(sessionId)
		return Promise.resolve(found === undefined ? undefined : structuredClone(found))
	}

	save(sessionId: string, state: TState): Promise<void> {
		this.#sessions.set(sessionId, structuredClone(state))
		return Promise.resolve()
	}

	delete(sessionId: string): Promise<void> {
		this.#sessions.delete(sessionId)
		return Promise.resolve()
	}
}

export { InMemorySessionStore }
export type { NativeSessionStore }
