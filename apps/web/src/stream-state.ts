import type { ConversationItem, ResponseStreamEvent } from "@cantos/core"

/** Applies a Responses-API SSE event immutably to a flat ConversationItem list. */
function applyStreamEvent(items: readonly ConversationItem[], event: ResponseStreamEvent): ConversationItem[] {
	if (event.type === "response.output_item.added") {
		return [...items, event.item]
	}
	if (event.type === "response.output_text.delta") {
		return items.map((item) => {
			if (item.id !== event.item_id || item.type !== "message") {
				return item
			}
			const existing = item.content[0]?.text ?? ""
			return { ...item, content: [{ type: "output_text", text: `${existing}${event.delta}` }] }
		})
	}
	if (event.type === "response.reasoning_summary_text.delta") {
		return items.map((item) => {
			if (item.id !== event.item_id || item.type !== "reasoning") {
				return item
			}
			return { ...item, summary: `${item.summary}${event.delta}` }
		})
	}
	if (event.type === "response.output_item.done") {
		const exists = items.some((item) => item.id === event.item.id)
		return exists ? items.map((item) => (item.id === event.item.id ? event.item : item)) : [...items, event.item]
	}
	return [...items]
}

export { applyStreamEvent }
