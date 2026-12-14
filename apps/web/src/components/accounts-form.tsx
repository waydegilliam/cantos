import type { Provider, ProviderAccount, ProviderAuthType } from "@cantos/core"

import type { OauthStartResult } from "@/api"

interface ApiKeyFieldsProps {
	provider: Provider
	apiKey: string
	busy: boolean
	onChangeApiKey: (value: string) => void
	onSaveApiKey: () => void
}

interface ManualCodeFieldsProps {
	oauthCode: string
	busy: boolean
	onChangeOauthCode: (value: string) => void
	onCompleteClaudeCode: () => void
}

interface ModeToggleBarProps {
	provider: Provider
	authType: ProviderAuthType
	onSelectProvider: (next: Provider) => void
	onSelectAuthType: (next: ProviderAuthType) => void
}

interface AuthActionPanelProps {
	provider: Provider
	authType: ProviderAuthType
	apiKey: string
	oauthFlow?: OauthStartResult
	oauthCode: string
	busy: boolean
	onChangeApiKey: (value: string) => void
	onChangeOauthCode: (value: string) => void
	onSaveApiKey: () => void
	onStartOauth: () => void
	onCompleteClaudeCode: () => void
}

function ApiKeyFields({ provider, apiKey, busy, onChangeApiKey, onSaveApiKey }: ApiKeyFieldsProps) {
	return (
		<div className="flex gap-2">
			<input
				type="password"
				value={apiKey}
				onChange={(event) => onChangeApiKey(event.target.value)}
				placeholder={provider === "claude" ? "sk-ant-..." : "sk-..."}
				className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500"
			/>
			<button
				type="button"
				disabled={busy || apiKey.trim().length === 0}
				onClick={onSaveApiKey}
				className="rounded-lg bg-zinc-100 px-3.5 py-2 text-xs font-medium text-zinc-950 disabled:opacity-40"
			>
				Save
			</button>
		</div>
	)
}

function ManualCodeFields({ oauthCode, busy, onChangeOauthCode, onCompleteClaudeCode }: ManualCodeFieldsProps) {
	return (
		<div className="space-y-2">
			<p className="text-xs text-zinc-400">
				Finish login in your browser and paste the authorization code below:
			</p>
			<div className="flex gap-2">
				<input
					type="text"
					value={oauthCode}
					onChange={(event) => onChangeOauthCode(event.target.value)}
					placeholder="Paste authorization code"
					className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100"
				/>
				<button
					type="button"
					disabled={busy || oauthCode.trim().length === 0}
					onClick={onCompleteClaudeCode}
					className="rounded-lg bg-zinc-100 px-3.5 py-2 text-xs font-medium text-zinc-950 disabled:opacity-40"
				>
					Complete
				</button>
			</div>
		</div>
	)
}

function ModeToggleBar({ provider, authType, onSelectProvider, onSelectAuthType }: ModeToggleBarProps) {
	const activeClassName = "rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium capitalize text-zinc-950"
	const idleClassName =
		"rounded-lg border border-zinc-800 px-3 py-1.5 text-xs capitalize text-zinc-400 hover:text-zinc-100"
	const authActiveClassName = "rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100"
	const authIdleClassName = "rounded-lg px-3 py-1.5 text-xs text-zinc-500 hover:text-zinc-200"

	return (
		<div className="flex gap-2">
			{(["claude", "codex"] as const).map((item) => (
				<button
					key={item}
					type="button"
					onClick={() => onSelectProvider(item)}
					className={provider === item ? activeClassName : idleClassName}
				>
					{item}
				</button>
			))}
			<div className="ml-auto flex gap-2">
				<button
					type="button"
					onClick={() => onSelectAuthType("oauth")}
					className={authType === "oauth" ? authActiveClassName : authIdleClassName}
				>
					OAuth
				</button>
				<button
					type="button"
					onClick={() => onSelectAuthType("api_key")}
					className={authType === "api_key" ? authActiveClassName : authIdleClassName}
				>
					API Key
				</button>
			</div>
		</div>
	)
}

function AuthActionPanel(props: AuthActionPanelProps) {
	if (props.authType === "api_key") {
		return (
			<ApiKeyFields
				provider={props.provider}
				apiKey={props.apiKey}
				busy={props.busy}
				onChangeApiKey={props.onChangeApiKey}
				onSaveApiKey={props.onSaveApiKey}
			/>
		)
	}
	if (props.oauthFlow === undefined) {
		return (
			<button
				type="button"
				disabled={props.busy}
				onClick={props.onStartOauth}
				className="w-full rounded-lg bg-zinc-100 px-3.5 py-2 text-xs font-medium text-zinc-950 hover:bg-white disabled:opacity-40"
			>
				Sign in with {props.provider === "claude" ? "Claude" : "Codex"} OAuth
			</button>
		)
	}
	if (props.oauthFlow.mode === "manual_code") {
		return (
			<ManualCodeFields
				oauthCode={props.oauthCode}
				busy={props.busy}
				onChangeOauthCode={props.onChangeOauthCode}
				onCompleteClaudeCode={props.onCompleteClaudeCode}
			/>
		)
	}
	return <p className="text-xs text-amber-300">Waiting for browser OAuth callback on localhost…</p>
}

function AccountRow({ account, onDelete }: { account: ProviderAccount; onDelete: () => void }) {
	return (
		<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs">
			<div className="flex items-center gap-2">
				<span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-200 uppercase">
					{account.type}
				</span>
				<span className="rounded bg-zinc-800/60 px-1.5 py-0.5 text-zinc-400">{account.auth_type}</span>
				<span className="text-zinc-100">{account.label}</span>
			</div>
			<button type="button" onClick={onDelete} className="text-zinc-500 hover:text-red-400">
				Remove
			</button>
		</div>
	)
}

function AccountsList({
	accounts,
	onDelete
}: {
	accounts: readonly ProviderAccount[]
	onDelete: (id: string) => void
}) {
	return (
		<div className="space-y-2">
			{accounts.length === 0 ? (
				<p className="text-xs text-zinc-500">No accounts connected yet. Add one below.</p>
			) : (
				accounts.map((account) => (
					<AccountRow key={account.id} account={account} onDelete={() => onDelete(account.id)} />
				))
			)}
		</div>
	)
}

export { AccountsList, AuthActionPanel, ModeToggleBar }
