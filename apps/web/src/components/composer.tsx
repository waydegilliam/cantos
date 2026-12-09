import { useState, type KeyboardEvent } from "react"

interface ComposerProps {
	disabled: boolean
	isStreaming: boolean
	onSend: (text: string) => void
	onStop: () => void
}

interface SendOrStopButtonProps {
	isStreaming: boolean
	canSend: boolean
	onSend: () => void
	onStop: () => void
}

function SendOrStopButton({ isStreaming, canSend, onSend, onStop }: SendOrStopButtonProps) {
	if (isStreaming) {
		return (
			<button
				type="button"
				onClick={onStop}
				className="rounded-xl bg-red-500/20 px-4 py-2.5 text-sm font-medium text-red-300 ring-1 ring-red-500/40 transition hover:bg-red-500/30"
			>
				Stop
			</button>
		)
	}
	return (
		<button
			type="button"
			disabled={!canSend}
			onClick={onSend}
			className="rounded-xl bg-zinc-100 px-4 py-2.5 text-sm font-medium text-zinc-950 transition hover:bg-white disabled:opacity-40"
		>
			Send
		</button>
	)
}

function Composer({ disabled, isStreaming, onSend, onStop }: ComposerProps) {
	const [draft, setDraft] = useState("")

	function submit() {
		const trimmed = draft.trim()
		if (trimmed.length === 0 || disabled || isStreaming) {
			return
		}
		setDraft("")
		onSend(trimmed)
	}

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault()
			submit()
		}
	}

	return (
		<div className="border-t border-zinc-800 bg-zinc-950 p-4">
			<div className="mx-auto flex max-w-3xl items-end gap-3">
				<textarea
					rows={2}
					value={draft}
					disabled={disabled}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={handleKeyDown}
					placeholder={disabled ? "Connect an account to start chatting..." : "Message Claude or Codex..."}
					className="flex-1 resize-none rounded-xl border border-zinc-800 bg-zinc-900 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none disabled:opacity-50"
				/>
				<SendOrStopButton
					isStreaming={isStreaming}
					canSend={!disabled && draft.trim().length > 0}
					onSend={submit}
					onStop={onStop}
				/>
			</div>
		</div>
	)
}

export { Composer }
