/** A single Server-Sent Event parsed from an HTTP text/event-stream body. */
interface SseEvent {
	event?: string
	data: string
	id?: string
}

function flushBlock(lines: readonly string[]): SseEvent | undefined {
	let event: string | undefined
	let id: string | undefined
	const dataLines: string[] = []

	for (const rawLine of lines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
		if (line.length === 0 || line.startsWith(":")) {
			continue
		}
		const colon = line.indexOf(":")
		const field = colon === -1 ? line : line.slice(0, colon)
		const rawValue = colon === -1 ? "" : line.slice(colon + 1)
		const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue

		if (field === "event") {
			event = value
		} else if (field === "data") {
			dataLines.push(value)
		} else if (field === "id") {
			id = value
		}
	}

	if (dataLines.length === 0) {
		return undefined
	}
	return { event, data: dataLines.join("\n"), id }
}

/** Streams parsed SSE events from a Fetch ReadableStream with optional abort support. */
async function* parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	let pendingLines: string[] = []

	try {
		for (;;) {
			if (signal?.aborted === true) {
				break
			}
			const chunk = await reader.read()
			if (chunk.done) {
				break
			}
			buffer += decoder.decode(chunk.value, { stream: true })
			const parts = buffer.split("\n")
			buffer = parts.pop() ?? ""

			for (const part of parts) {
				const trimmed = part.endsWith("\r") ? part.slice(0, -1) : part
				if (trimmed.length === 0) {
					const parsed = flushBlock(pendingLines)
					pendingLines = []
					if (parsed !== undefined) {
						yield parsed
					}
				} else {
					pendingLines.push(trimmed)
				}
			}
		}

		buffer += decoder.decode()
		if (buffer.length > 0) {
			pendingLines.push(buffer)
		}
		const finalEvent = flushBlock(pendingLines)
		if (finalEvent !== undefined) {
			yield finalEvent
		}
	} finally {
		try {
			await reader.cancel()
		} catch {
			// Stream already closed or aborted.
		}
		reader.releaseLock()
	}
}

export { parseSseStream }
export type { SseEvent }
