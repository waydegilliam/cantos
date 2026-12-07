/** A single Server-Sent Event parsed from an HTTP text/event-stream body. */
interface SseEvent {
	event?: string
	data: string
	id?: string
}

interface ParsedSseLine {
	field: string
	value: string
}

function parseSseLine(rawLine: string): ParsedSseLine | undefined {
	const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
	if (line.length === 0 || line.startsWith(":")) {
		return undefined
	}
	const colon = line.indexOf(":")
	const field = colon === -1 ? line : line.slice(0, colon)
	const rawValue = colon === -1 ? "" : line.slice(colon + 1)
	const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue
	return { field, value }
}

function flushBlock(lines: readonly string[]): SseEvent | undefined {
	const state: { event?: string; id?: string; dataLines: string[] } = { dataLines: [] }

	for (const rawLine of lines) {
		const parsed = parseSseLine(rawLine)
		if (parsed?.field === "event") {
			state.event = parsed.value
		} else if (parsed?.field === "data") {
			state.dataLines.push(parsed.value)
		} else if (parsed?.field === "id") {
			state.id = parsed.value
		}
	}

	return state.dataLines.length === 0
		? undefined
		: { event: state.event, data: state.dataLines.join("\n"), id: state.id }
}

function consumeParts(parts: readonly string[], pendingLines: string[]): SseEvent[] {
	const emitted: SseEvent[] = []
	for (const part of parts) {
		const trimmed = part.endsWith("\r") ? part.slice(0, -1) : part
		if (trimmed.length === 0) {
			const parsed = flushBlock(pendingLines)
			pendingLines.length = 0
			if (parsed !== undefined) {
				emitted.push(parsed)
			}
		} else {
			pendingLines.push(trimmed)
		}
	}
	return emitted
}

async function safeReleaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		await reader.cancel()
	} catch {
		// Stream already closed or aborted.
	}
	reader.releaseLock()
}

function splitBufferLines(state: { buffer: string }, text: string): string[] {
	state.buffer += text
	const parts = state.buffer.split("\n")
	state.buffer = parts.pop() ?? ""
	return parts
}

function attachAbortCancel(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): () => void {
	if (signal === undefined) {
		return () => undefined
	}
	const onAbort = () => {
		void reader.cancel().catch(() => undefined)
	}
	signal.addEventListener("abort", onAbort, { once: true })
	return () => signal.removeEventListener("abort", onAbort)
}

async function* readSseChunks(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	pendingLines: string[],
	signal?: AbortSignal
): AsyncGenerator<SseEvent> {
	const decoder = new TextDecoder()
	const state = { buffer: "" }

	for (;;) {
		const chunk = signal?.aborted === true ? { done: true as const, value: undefined } : await reader.read()
		if (chunk.done) {
			break
		}
		yield* consumeParts(splitBufferLines(state, decoder.decode(chunk.value, { stream: true })), pendingLines)
	}

	const trailing = signal?.aborted === true ? "" : `${state.buffer}${decoder.decode()}`
	if (trailing.length > 0) {
		pendingLines.push(trailing)
	}
}

/**
 * Streams parsed Server-Sent Events from a Fetch `ReadableStream`.
 *
 * Handles arbitrary TCP chunk splits across multi-byte UTF-8 sequences and CRLF
 * boundaries, and always cancels/releases the stream reader in `finally` so
 * aborted turns do not leak open sockets.
 */
async function* parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
	const reader = body.getReader()
	const pendingLines: string[] = []
	const detachAbort = attachAbortCancel(reader, signal)

	try {
		yield* readSseChunks(reader, pendingLines, signal)
		const finalEvent = signal?.aborted === true ? undefined : flushBlock(pendingLines)
		if (finalEvent !== undefined) {
			yield finalEvent
		}
	} finally {
		detachAbort()
		await safeReleaseReader(reader)
	}
}

export { parseSseStream }
export type { SseEvent }
