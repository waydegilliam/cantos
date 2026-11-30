import { useState } from "react"

import { AccountsModal } from "@/components/accounts-modal"
import { ChatHeader } from "@/components/chat-header"
import { ChatThread } from "@/components/chat-thread"
import { Composer } from "@/components/composer"
import { Sidebar } from "@/components/sidebar"
import { type ChatWorkspace, useChatWorkspace } from "@/use-chat-workspace"

function ChatPane({ chat, onOpenAccounts }: { chat: ChatWorkspace; onOpenAccounts: () => void }) {
	const activeConversation = chat.conversations.find((conv) => conv.id === chat.activeId)
	return (
		<main className="flex min-w-0 flex-1 flex-col">
			<ChatHeader
				title={activeConversation?.title ?? "New Chat"}
				accounts={chat.accounts}
				selectedAccountId={chat.selectedAccountId}
				selectedModel={chat.selectedModel}
				onChangeAccount={chat.handleSelectAccount}
				onChangeModel={chat.handleSelectModel}
			/>
			{chat.errorMessage !== undefined && (
				<div className="border-b border-red-500/30 bg-red-500/10 px-6 py-2 text-xs text-red-300">
					{chat.errorMessage}
				</div>
			)}
			<ChatThread items={chat.items} />
			<Composer
				disabled={chat.accounts.length === 0}
				isStreaming={chat.isStreaming}
				onSend={(text) => void chat.sendMessage(text, onOpenAccounts)}
				onStop={chat.handleStopStreaming}
			/>
		</main>
	)
}

function App() {
	const [showAccounts, setShowAccounts] = useState(false)
	const chat = useChatWorkspace()

	return (
		<div className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
			<Sidebar
				conversations={chat.conversations}
				activeConversationId={chat.activeId}
				accountCount={chat.accounts.length}
				onSelectConversation={(id) => void chat.loadConversation(id)}
				onCreateConversation={() => void chat.createNewChat()}
				onDeleteConversation={(id) => void chat.removeChat(id)}
				onOpenAccounts={() => setShowAccounts(true)}
			/>
			<ChatPane chat={chat} onOpenAccounts={() => setShowAccounts(true)} />
			{showAccounts && (
				<AccountsModal
					accounts={chat.accounts}
					onClose={() => setShowAccounts(false)}
					onChanged={chat.handleRefreshAccounts}
				/>
			)}
		</div>
	)
}

export { App }
