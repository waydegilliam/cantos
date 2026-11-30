import type { ProviderKind } from "@cantos/core"

import type { OauthStartResult } from "@/api"

function ApiKeyFields({
	provider,
	apiKey,
	busy,
	onChangeApiKey,
	onSaveApiKey
}: {
	provider: ProviderKind
	apiKey: string
	busy: boolean
	onChangeApiKey: (value: string) => void
	onSaveApiKey: () => void
}) {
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

function ManualCodeFields({
	oauthCode,
	busy,
	onChangeOauthCode,
	onCompleteClaudeCode
}: {
	oauthCode: string
	busy: boolean
	onChangeOauthCode: (value: string) => void
	onCompleteClaudeCode: () => void
}) {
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

function ModeToggleBar({
	provider,
	authKind,
	onSelectProvider,
	onSelectAuthKind
}: {
	provider: ProviderKind
	authKind: "oauth" | "api_key"
	onSelectProvider: (next: ProviderKind) => void
	onSelectAuthKind: (next: "oauth" | "api_key") => void
}) {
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
					onClick={() => onSelectAuthKind("oauth")}
					className={authKind === "oauth" ? authActiveClassName : authIdleClassName}
				>
					OAuth
				</button>
				<button
					type="button"
					onClick={() => onSelectAuthKind("api_key")}
					className={authKind === "api_key" ? authActiveClassName : authIdleClassName}
				>
					API Key
				</button>
			</div>
		</div>
	)
}

function AuthActionPanel(props: {
	provider: ProviderKind
	authKind: "oauth" | "api_key"
	apiKey: string
	oauthFlow?: OauthStartResult
	oauthCode: string
	busy: boolean
	onChangeApiKey: (value: string) => void
	onChangeOauthCode: (value: string) => void
	onSaveApiKey: () => void
	onStartOauth: () => void
	onCompleteClaudeCode: () => void
}) {
	if (props.authKind === "api_key") {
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

export { AuthActionPanel, ModeToggleBar }
