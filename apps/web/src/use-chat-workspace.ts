import { useCallback, useEffect, useRef, useState } from "react"

import {
	type Conversation,
	type ConversationItem,
	MODEL_DEFAULTS,
	type ModelId,
	type ProviderAccount
} from "@cantos/core"

import {
	cancelResponse,
	createConversation,
	deleteConversation,
	getConversation,
	listAccounts,
	listConversations,
	streamConversationResponse
} from "@/api"
import { applyStreamEvent } from "@/stream-state"

interface WorkspaceRefs {
	responseIdRef: { current: string | undefined }
	abortRef: { current: AbortController | undefined }
}

interface StreamingTurnOptions {
	conversationId: string
	text: string
	accountId: string
	model?: ModelId
	refs: WorkspaceRefs
	onItemsUpdate: (updater: (prev: ConversationItem[]) => ConversationItem[]) => void
	onError: (message: string) => void
}

interface InitialLoadOptions {
	refreshAccounts: () => Promise<void>
	setConversations: (list: Conversation[]) => void
	loadConversation: (id: string) => Promise<void>
	setErrorMessage: (message: string | undefined) => void
}

interface ChatActionsOptions {
	acct: ReturnType<typeof useAccountsState>
	conv: ReturnType<typeof useConversationsState>
	refs: WorkspaceRefs
	setIsStreaming: (value: boolean) => void
	setErrorMessage: (message: string | undefined) => void
}

function makeOptimisticUserItem(text: string): ConversationItem {
	return {
		id: `local_${crypto.randomUUID()}`,
		type: "message",
		role: "user",
		content: [{ type: "input_text", text }],
		created_at: Date.now()
	}
}

async function runStreamingTurn(opts: StreamingTurnOptions): Promise<void> {
	const controller = new AbortController()
	opts.refs.abortRef.current = controller
	try {
		await streamConversationResponse(
			{ conversation: opts.conversationId, input: opts.text, account_id: opts.accountId, model: opts.model },
			(event) => {
				if (event.type === "response.created") {
					opts.refs.responseIdRef.current = event.response_id
				}
				if (event.type === "response.completed" && event.error !== undefined) {
					opts.onError(event.error)
				}
				opts.onItemsUpdate((prev) => applyStreamEvent(prev, event))
			},
			controller.signal
		)
	} catch (error) {
		if (!controller.signal.aborted) {
			opts.onError(error instanceof Error ? error.message : String(error))
		}
	} finally {
		opts.refs.responseIdRef.current = undefined
		opts.refs.abortRef.current = undefined
	}
}

function useAccountsState() {
	const [accounts, setAccounts] = useState<ProviderAccount[]>([])
	const [selectedAccountId, setSelectedAccountId] = useState<string | undefined>(undefined)
	const [selectedModel, setSelectedModel] = useState<ModelId | undefined>(undefined)

	const handleRefreshAccounts = useCallback(async () => {
		const list = await listAccounts()
		setAccounts(list)
		setSelectedAccountId((current) => {
			if (current !== undefined || list[0] === undefined) {
				return current
			}
			setSelectedModel(MODEL_DEFAULTS[list[0].type][0])
			return list[0].id
		})
	}, [])

	const handleSelectAccount = (accountId: string) => {
		setSelectedAccountId(accountId)
		const acct = accounts.find((item) => item.id === accountId)
		if (acct !== undefined) {
			setSelectedModel(MODEL_DEFAULTS[acct.type][0])
		}
	}

	return {
		accounts,
		selectedAccountId,
		selectedModel,
		setSelectedAccountId,
		handleSelectModel: setSelectedModel,
		handleRefreshAccounts,
		handleSelectAccount
	}
}

function useConversationsState(
	setSelectedAccountId: (id: string) => void,
	setSelectedModel: (model: ModelId) => void,
	setErrorMessage: (message: string | undefined) => void
) {
	const [conversations, setConversations] = useState<Conversation[]>([])
	const [activeId, setActiveId] = useState<string | undefined>(undefined)
	const [items, setItems] = useState<ConversationItem[]>([])

	const loadConversation = useCallback(
		async (id: string) => {
			setActiveId(id)
			setErrorMessage(undefined)
			const detail = await getConversation(id)
			setItems(detail.items)
			if (detail.default_account_id !== undefined) {
				setSelectedAccountId(detail.default_account_id)
			}
			if (detail.default_model !== undefined) {
				setSelectedModel(detail.default_model)
			}
		},
		[setErrorMessage, setSelectedAccountId, setSelectedModel]
	)

	return { conversations, setConversations, activeId, setActiveId, items, setItems, loadConversation }
}

function useInitialLoad(opts: InitialLoadOptions) {
	const { refreshAccounts, setConversations, loadConversation, setErrorMessage } = opts
	useEffect(() => {
		void (async () => {
			try {
				const [, list] = await Promise.all([refreshAccounts(), listConversations()])
				setConversations(list)
				if (list[0] !== undefined) {
					await loadConversation(list[0].id)
				}
			} catch (error) {
				setErrorMessage(error instanceof Error ? error.message : String(error))
			}
		})()
	}, [loadConversation, refreshAccounts, setConversations, setErrorMessage])
}

function createStopHandler(refs: WorkspaceRefs) {
	return () => {
		const respId = refs.responseIdRef.current
		refs.abortRef.current?.abort()
		if (respId !== undefined) {
			void cancelResponse(respId).catch(() => undefined)
		}
	}
}

function createRemoveChat(conv: ReturnType<typeof useConversationsState>) {
	return async (id: string) => {
		await deleteConversation(id)
		const remaining = await listConversations()
		conv.setConversations(remaining)
		if (conv.activeId === id) {
			if (remaining[0] === undefined) {
				conv.setActiveId(undefined)
				conv.setItems([])
			} else {
				await conv.loadConversation(remaining[0].id)
			}
		}
	}
}

function useChatActions(opts: ChatActionsOptions) {
	const createNewChat = async () => {
		const created = await createConversation({
			default_account_id: opts.acct.selectedAccountId,
			default_model: opts.acct.selectedModel
		})
		opts.conv.setConversations((prev) => [created, ...prev])
		opts.conv.setActiveId(created.id)
		opts.conv.setItems([])
		return created.id
	}

	const sendMessage = async (text: string, onMissingAccount: () => void) => {
		if (opts.acct.selectedAccountId === undefined) {
			onMissingAccount()
			return
		}
		opts.setErrorMessage(undefined)
		const conversationId = opts.conv.activeId ?? (await createNewChat())
		opts.conv.setItems((prev) => [...prev, makeOptimisticUserItem(text)])
		opts.setIsStreaming(true)
		try {
			await runStreamingTurn({
				conversationId,
				text,
				accountId: opts.acct.selectedAccountId,
				model: opts.acct.selectedModel,
				refs: opts.refs,
				onItemsUpdate: opts.conv.setItems,
				onError: opts.setErrorMessage
			})
			opts.conv.setConversations(await listConversations())
		} finally {
			opts.setIsStreaming(false)
		}
	}

	return {
		createNewChat,
		removeChat: createRemoveChat(opts.conv),
		sendMessage,
		handleStopStreaming: createStopHandler(opts.refs)
	}
}

function useChatWorkspace() {
	const [isStreaming, setIsStreaming] = useState(false)
	const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined)
	const responseIdRef = useRef<string | undefined>(undefined)
	const abortRef = useRef<AbortController | undefined>(undefined)
	const acct = useAccountsState()
	const conv = useConversationsState(acct.setSelectedAccountId, acct.handleSelectModel, setErrorMessage)
	useInitialLoad({
		refreshAccounts: acct.handleRefreshAccounts,
		setConversations: conv.setConversations,
		loadConversation: conv.loadConversation,
		setErrorMessage
	})
	const actions = useChatActions({
		acct,
		conv,
		refs: { responseIdRef, abortRef },
		setIsStreaming,
		setErrorMessage
	})
	return {
		accounts: acct.accounts,
		selectedAccountId: acct.selectedAccountId,
		selectedModel: acct.selectedModel,
		handleSelectModel: acct.handleSelectModel,
		handleRefreshAccounts: acct.handleRefreshAccounts,
		handleSelectAccount: acct.handleSelectAccount,
		...actions,
		conversations: conv.conversations,
		activeId: conv.activeId,
		items: conv.items,
		isStreaming,
		errorMessage,
		loadConversation: conv.loadConversation
	}
}

type ChatWorkspace = ReturnType<typeof useChatWorkspace>

export { useChatWorkspace }
export type { ChatWorkspace }
