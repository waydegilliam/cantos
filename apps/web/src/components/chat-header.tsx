import { MODEL_DEFAULTS, ModelId, type ProviderAccount } from "@cantos/core"

interface ChatHeaderProps {
	title: string
	accounts: readonly ProviderAccount[]
	selectedAccountId?: string
	selectedModel?: ModelId
	onChangeAccount: (accountId: string) => void
	onChangeModel: (model: ModelId) => void
}

interface AccountSelectProps {
	accounts: readonly ProviderAccount[]
	selectedAccountId?: string
	onChangeAccount: (accountId: string) => void
}

interface ModelSelectProps {
	models: readonly ModelId[]
	selectedModel?: ModelId
	onChangeModel: (model: ModelId) => void
}

function AccountSelect({ accounts, selectedAccountId, onChangeAccount }: AccountSelectProps) {
	return (
		<select
			aria-label="Account"
			value={selectedAccountId ?? ""}
			onChange={(event) => onChangeAccount(event.target.value)}
			className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200"
		>
			{accounts.length === 0 ? (
				<option value="">No accounts</option>
			) : (
				accounts.map((acct) => (
					<option key={acct.id} value={acct.id}>
						{acct.type.toUpperCase()} · {acct.label} ({acct.auth_type})
					</option>
				))
			)}
		</select>
	)
}

function ModelSelect({ models, selectedModel, onChangeModel }: ModelSelectProps) {
	if (models.length === 0) {
		return false
	}
	return (
		<select
			aria-label="Model"
			value={selectedModel ?? models[0] ?? ""}
			onChange={(event) => {
				const parsed = ModelId.safeParse(event.target.value)
				if (parsed.success) {
					onChangeModel(parsed.data)
				}
			}}
			className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200"
		>
			{models.map((model) => (
				<option key={model} value={model}>
					{model}
				</option>
			))}
		</select>
	)
}

function ChatHeader(props: ChatHeaderProps) {
	const activeAccount = props.accounts.find((acct) => acct.id === props.selectedAccountId)
	const models = activeAccount === undefined ? [] : MODEL_DEFAULTS[activeAccount.type]

	return (
		<header className="flex items-center justify-between gap-4 border-b border-zinc-800 px-6 py-3">
			<h1 className="truncate text-sm font-medium text-zinc-100">{props.title}</h1>
			<div className="flex items-center gap-2">
				<AccountSelect
					accounts={props.accounts}
					selectedAccountId={props.selectedAccountId}
					onChangeAccount={props.onChangeAccount}
				/>
				<ModelSelect models={models} selectedModel={props.selectedModel} onChangeModel={props.onChangeModel} />
			</div>
		</header>
	)
}

export { ChatHeader }
