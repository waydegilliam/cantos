import { useState } from "react"

import type { Provider, ProviderAccount, ProviderAuthType } from "@cantos/core"

import {
	completeClaudeOauth,
	connectApiKeyAccount,
	deleteAccount,
	type OauthStartResult,
	pollOauthStatus,
	startOauthAccount
} from "@/api"
import { isNativeShell, openExternal } from "@/bridge"
import { AuthActionPanel, ModeToggleBar } from "@/components/accounts-form"

interface AccountsModalProps {
	accounts: readonly ProviderAccount[]
	onClose: () => void
	onChanged: () => Promise<void>
}

interface PollOptions {
	flowId: string
	remaining: number
	onComplete: () => Promise<void>
	onError: (message: string) => void
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms)
	})
}

function openAuthUrl(url: string) {
	if (isNativeShell()) {
		void openExternal(url)
	} else {
		window.open(url, "_blank", "noopener,noreferrer")
	}
}

async function pollUntilSettled(opts: PollOptions): Promise<void> {
	if (opts.remaining <= 0) {
		opts.onError("OAuth login timed out")
		return
	}
	await delay(1500)
	const status = await pollOauthStatus(opts.flowId)
	if (status.status === "completed") {
		await opts.onComplete()
	} else if (status.status === "failed") {
		opts.onError(status.error ?? "OAuth login failed")
	} else {
		await pollUntilSettled({ ...opts, remaining: opts.remaining - 1 })
	}
}

function AccountRow({ account, onDelete }: { account: ProviderAccount; onDelete: () => void }) {
	return (
		<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-xs">
			<div className="flex items-center gap-2">
				<span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-200 uppercase">
					{account.provider}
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

function ModalHeader({ onClose }: { onClose: () => void }) {
	return (
		<div className="flex items-center justify-between">
			<h2 className="text-base font-semibold text-zinc-100">Connected Accounts</h2>
			<button type="button" onClick={onClose} className="text-sm text-zinc-400 hover:text-zinc-100">
				Close
			</button>
		</div>
	)
}

function useTaskRunner(onError: (message?: string) => void) {
	const [busy, setBusy] = useState(false)
	const runTask = async (task: () => Promise<void>) => {
		setBusy(true)
		onError(undefined)
		try {
			await task()
		} catch (error) {
			onError(error instanceof Error ? error.message : String(error))
		} finally {
			setBusy(false)
		}
	}
	return { busy, runTask }
}

interface ConnectHandlerOpts {
	provider: Provider
	label: string
	apiKey: string
	oauthFlow: OauthStartResult | undefined
	oauthCode: string
	setLabel: (value: string) => void
	setApiKey: (value: string) => void
	setOauthFlow: (flow: OauthStartResult | undefined) => void
	resetFlow: () => void
	onChanged: () => Promise<void>
	onError: (message?: string) => void
	runTask: (task: () => Promise<void>) => Promise<void>
}

function buildSaveApiKeyHandler(opts: ConnectHandlerOpts) {
	return () => {
		void opts.runTask(async () => {
			await connectApiKeyAccount({
				provider: opts.provider,
				label: opts.label.trim() || `${opts.provider} API Key`,
				apiKey: opts.apiKey.trim()
			})
			opts.setLabel("")
			opts.setApiKey("")
			await opts.onChanged()
		})
	}
}

function buildConnectHandlers(opts: ConnectHandlerOpts) {
	const handleStartOauth = () => {
		void opts.runTask(async () => {
			const started = await startOauthAccount({ provider: opts.provider, label: opts.label.trim() || undefined })
			opts.setOauthFlow(started)
			openAuthUrl(started.authorizeUrl)
			if (started.mode === "loopback") {
				void pollUntilSettled({
					flowId: started.flowId,
					remaining: 120,
					onComplete: async () => {
						opts.resetFlow()
						await opts.onChanged()
					},
					onError: (message) => {
						opts.onError(message)
						opts.setOauthFlow(undefined)
					}
				})
			}
		})
	}
	const handleCompleteClaudeCode = () => {
		if (opts.oauthFlow === undefined) {
			return
		}
		const { flowId } = opts.oauthFlow
		void opts.runTask(async () => {
			await completeClaudeOauth({ flowId, code: opts.oauthCode.trim(), label: opts.label.trim() || undefined })
			opts.resetFlow()
			await opts.onChanged()
		})
	}
	return { handleSaveApiKey: buildSaveApiKeyHandler(opts), handleStartOauth, handleCompleteClaudeCode }
}

function useConnectForm(onChanged: () => Promise<void>, onError: (message?: string) => void) {
	const [provider, setProvider] = useState<Provider>("claude")
	const [authType, setAuthType] = useState<ProviderAuthType>("oauth")
	const [label, setLabel] = useState("")
	const [apiKey, setApiKey] = useState("")
	const [oauthFlow, setOauthFlow] = useState<OauthStartResult | undefined>(undefined)
	const [oauthCode, setOauthCode] = useState("")
	const { busy, runTask } = useTaskRunner(onError)
	const resetFlow = () => {
		setOauthFlow(undefined)
		setOauthCode("")
		setLabel("")
	}
	const handlers = buildConnectHandlers({
		provider,
		label,
		apiKey,
		oauthFlow,
		oauthCode,
		setLabel,
		setApiKey,
		setOauthFlow,
		resetFlow,
		onChanged,
		onError,
		runTask
	})
	return {
		provider,
		authType,
		label,
		apiKey,
		oauthFlow,
		oauthCode,
		busy,
		setLabel,
		handleChangeApiKey: setApiKey,
		handleChangeOauthCode: setOauthCode,
		handleSelectProvider: (next: Provider) => {
			setProvider(next)
			setOauthFlow(undefined)
		},
		handleSelectAuthType: (next: ProviderAuthType) => {
			setAuthType(next)
			setOauthFlow(undefined)
		},
		...handlers
	}
}

function ConnectAccountSection(props: { onChanged: () => Promise<void>; onError: (message?: string) => void }) {
	const form = useConnectForm(props.onChanged, props.onError)
	return (
		<div className="space-y-3 border-t border-zinc-800 pt-4">
			<ModeToggleBar
				provider={form.provider}
				authType={form.authType}
				onSelectProvider={form.handleSelectProvider}
				onSelectAuthType={form.handleSelectAuthType}
			/>
			<input
				type="text"
				value={form.label}
				onChange={(event) => form.setLabel(event.target.value)}
				placeholder="Account label (e.g. Work Claude, Personal Codex)"
				className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500"
			/>
			<AuthActionPanel
				provider={form.provider}
				authType={form.authType}
				apiKey={form.apiKey}
				oauthFlow={form.oauthFlow}
				oauthCode={form.oauthCode}
				busy={form.busy}
				onChangeApiKey={form.handleChangeApiKey}
				onChangeOauthCode={form.handleChangeOauthCode}
				onSaveApiKey={form.handleSaveApiKey}
				onStartOauth={form.handleStartOauth}
				onCompleteClaudeCode={form.handleCompleteClaudeCode}
			/>
		</div>
	)
}

function AccountsModal({ accounts, onClose, onChanged }: AccountsModalProps) {
	const [error, setError] = useState<string | undefined>(undefined)

	function handleDelete(id: string) {
		void (async () => {
			try {
				await deleteAccount(id)
				await onChanged()
			} catch (caughtError) {
				setError(caughtError instanceof Error ? caughtError.message : String(caughtError))
			}
		})()
	}

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
			<div className="w-full max-w-lg space-y-5 rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl">
				<ModalHeader onClose={onClose} />
				<AccountsList accounts={accounts} onDelete={handleDelete} />
				<ConnectAccountSection onChanged={onChanged} onError={setError} />
				{error !== undefined && (
					<p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
						{error}
					</p>
				)}
			</div>
		</div>
	)
}

export { AccountsModal }
export type { AccountsModalProps }
