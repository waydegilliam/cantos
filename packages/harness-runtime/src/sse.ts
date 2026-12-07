/** A single Server-Sent Event parsed from an HTTP text/event-stream body. */
interface SseEvent {
	event?: string
	data: string
	id?: string
}

const FRAME_SEPARATOR = /\r?\n\r?\n/u
const SSE_LINE = /^(?<field>[^:]+)(?:: ?(?<value>.*))?$/su

function parseEventBlock(block: string): SseEvent | undefined {
	const state: { event?: string; id?: string; dataLines: string[] } = { dataLines: [] }

	for (const rawLine of block.split("\n")) {
		const groups = SSE_LINE.exec(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine)?.groups
		const value = groups?.value ?? ""
		if (groups?.field === "event") {
			state.event = value
		} else if (groups?.field === "data") {
			state.dataLines.push(value)
		} else if (groups?.field === "id") {
			state.id = value
		}
	}

	return state.dataLines.length === 0
		? undefined
		: { event: state.event, data: state.dataLines.join("\n"), id: state.id }
}

/**
 * Streams parsed Server-Sent Events from a Fetch `ReadableStream`.
 *
 * Handles arbitrary TCP chunk splits across multi-byte UTF-8 sequences and CRLF
 * boundaries, and cancels the underlying stream on abort or early exit so open
 * sockets are not leaked.
 */
async function* parseSseStream(
	body: ReadableStream<Uint8Array<ArrayBuffer>>,
	signal?: AbortSignal
): AsyncGenerator<SseEvent> {
	let buffer = ""
	const decoded = body.pipeThrough(new TextDecoderStream(), { signal })

	try {
		for await (const chunk of decoded) {
			buffer += chunk
			const blocks = buffer.split(FRAME_SEPARATOR)
			buffer = blocks.pop() ?? ""
			for (const block of blocks) {
				const parsed = parseEventBlock(block)
				if (parsed !== undefined) {
					yield parsed
				}
			}
		}
	} catch (error) {
		if (signal?.aborted === true) {
			return
		}
		throw error
	}

	if (signal?.aborted !== true && buffer.length > 0) {
		const finalEvent = parseEventBlock(buffer)
		if (finalEvent !== undefined) {
			yield finalEvent
		}
	}
}

export { parseSseStream }
export type { SseEvent }
