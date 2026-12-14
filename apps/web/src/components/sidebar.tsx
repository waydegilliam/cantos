import type { Conversation } from "@cantos/core"

interface SidebarProps {
	conversations: readonly Conversation[]
	activeConversationId?: string
	accountCount: number
	onSelectConversation: (id: string) => void
	onCreateConversation: () => void
	onDeleteConversation: (id: string) => void
	onOpenAccounts: () => void
}

interface SidebarItemProps {
	conversation: Conversation
	isActive: boolean
	onSelect: () => void
	onDelete: () => void
}

function SidebarItem({ conversation, isActive, onSelect, onDelete }: SidebarItemProps) {
	const rowClassName = isActive
		? "group flex items-center justify-between gap-2 rounded-lg bg-zinc-800 px-3 py-2 text-sm text-zinc-50"
		: "group flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"

	return (
		<div className={rowClassName}>
			<button type="button" onClick={onSelect} className="min-w-0 flex-1 truncate text-left">
				{conversation.title}
			</button>
			<button
				type="button"
				aria-label={`Delete ${conversation.title}`}
				onClick={onDelete}
				className="rounded px-1.5 py-0.5 text-xs text-zinc-500 opacity-0 transition group-hover:opacity-100 hover:bg-zinc-700 hover:text-zinc-200"
			>
				×
			</button>
		</div>
	)
}

function SidebarFooter({ accountCount, onOpenAccounts }: { accountCount: number; onOpenAccounts: () => void }) {
	return (
		<div className="border-t border-zinc-800 p-3">
			<button
				type="button"
				onClick={onOpenAccounts}
				className="flex w-full items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800"
			>
				<span>Connected Accounts</span>
				<span className="rounded-full bg-zinc-800 px-2 py-0.5 text-zinc-300">{accountCount}</span>
			</button>
		</div>
	)
}

function Sidebar(props: SidebarProps) {
	return (
		<aside className="flex h-screen w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
			<div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
				<span className="text-sm font-semibold tracking-tight text-zinc-100">Cantos</span>
				<button
					type="button"
					onClick={props.onCreateConversation}
					className="rounded-md bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-950 transition hover:bg-white"
				>
					New Chat
				</button>
			</div>

			<nav className="flex-1 space-y-1 overflow-y-auto p-2">
				{props.conversations.length === 0 ? (
					<p className="px-3 py-4 text-xs text-zinc-500">No conversations yet.</p>
				) : (
					props.conversations.map((conversation) => (
						<SidebarItem
							key={conversation.id}
							conversation={conversation}
							isActive={conversation.id === props.activeConversationId}
							onSelect={() => props.onSelectConversation(conversation.id)}
							onDelete={() => props.onDeleteConversation(conversation.id)}
						/>
					))
				)}
			</nav>

			<SidebarFooter accountCount={props.accountCount} onOpenAccounts={props.onOpenAccounts} />
		</aside>
	)
}

export { Sidebar }
