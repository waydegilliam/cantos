import type { ConversationFunctionCallOutputItem, ConversationItem } from "@cantos/core"

interface ChatThreadProps {
	items: readonly ConversationItem[]
}

function indexOutputs(items: readonly ConversationItem[]): Map<string, ConversationFunctionCallOutputItem> {
	const map = new Map<string, ConversationFunctionCallOutputItem>()
	for (const item of items) {
		if (item.type === "function_call_output") {
			map.set(item.call_id, item)
		}
	}
	return map
}

function ProviderBadge({ provider, model }: { provider: string; model: string }) {
	return (
		<div className="mb-1.5 flex items-center gap-2 text-xs text-zinc-400">
			<span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-200 uppercase">{provider}</span>
			<span>{model}</span>
		</div>
	)
}

function MessageBubble({ item }: { item: Extract<ConversationItem, { type: "message" }> }) {
	const text = item.content.map((part) => part.text).join("\n")
	const isUser = item.role === "user"
	const wrapperClassName = isUser ? "flex justify-end" : "flex justify-start"
	const bubbleClassName = isUser
		? "max-w-2xl whitespace-pre-wrap rounded-2xl bg-zinc-100 px-4 py-2.5 text-sm text-zinc-950"
		: "max-w-3xl whitespace-pre-wrap rounded-2xl border border-zinc-800 bg-zinc-900/70 px-4 py-3 text-sm text-zinc-100"

	return (
		<div className={wrapperClassName}>
			<div className={bubbleClassName}>
				{item.role === "assistant" && (
					<ProviderBadge provider={item.provider.type} model={item.provider.model} />
				)}
				<div>{text || "…"}</div>
			</div>
		</div>
	)
}

function ReasoningBlock({ item }: { item: Extract<ConversationItem, { type: "reasoning" }> }) {
	return (
		<details className="max-w-3xl rounded-xl border border-zinc-800/80 bg-zinc-950/80 px-3.5 py-2 text-xs text-zinc-400">
			<summary className="cursor-pointer font-medium text-zinc-300 select-none">
				Reasoning ({item.provider.type})
			</summary>
			<pre className="mt-2 font-sans text-xs whitespace-pre-wrap text-zinc-400">{item.summary}</pre>
		</details>
	)
}

function toolStatusLabel(output: ConversationFunctionCallOutputItem | undefined): {
	label: string
	badgeClassName: string
} {
	if (output === undefined) {
		return { label: "running", badgeClassName: "text-amber-300" }
	}
	if (output.is_error === true) {
		return { label: "error", badgeClassName: "text-red-400" }
	}
	return { label: "done", badgeClassName: "text-emerald-400" }
}

function ToolCallCard({
	call,
	output
}: {
	call: Extract<ConversationItem, { type: "function_call" }>
	output?: ConversationFunctionCallOutputItem
}) {
	const status = toolStatusLabel(output)

	return (
		<details className="max-w-3xl rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2 text-xs">
			<summary className="flex cursor-pointer items-center justify-between gap-2 text-zinc-200">
				<span className="font-mono">{call.name}</span>
				<span className={status.badgeClassName}>{status.label}</span>
			</summary>
			<div className="mt-2 space-y-2">
				<pre className="overflow-x-auto rounded bg-zinc-900 p-2 text-zinc-300">{call.arguments}</pre>
				{output !== undefined && (
					<pre className="max-h-60 overflow-auto rounded bg-zinc-900 p-2 text-zinc-400">{output.output}</pre>
				)}
			</div>
		</details>
	)
}

function renderItem(item: ConversationItem, outputsByCallId: ReadonlyMap<string, ConversationFunctionCallOutputItem>) {
	if (item.type === "message") {
		return <MessageBubble key={item.id} item={item} />
	}
	if (item.type === "reasoning") {
		return <ReasoningBlock key={item.id} item={item} />
	}
	if (item.type === "function_call") {
		return <ToolCallCard key={item.id} call={item} output={outputsByCallId.get(item.call_id)} />
	}
	return false
}

function ChatThread({ items }: ChatThreadProps) {
	const outputsByCallId = indexOutputs(items)

	if (items.length === 0) {
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-sm text-zinc-500">
				Send a message to start chatting with Claude or Codex.
			</div>
		)
	}

	return (
		<div className="flex-1 space-y-4 overflow-y-auto px-6 py-6">
			{items.map((item) => renderItem(item, outputsByCallId))}
		</div>
	)
}

export { ChatThread }
export type { ChatThreadProps }
