import { useCallback, useEffect, useState } from "react"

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
import { AccountsList, AuthActionPanel, ModeToggleBar } from "@/components/accounts-form"

interface AccountsModalProps {
	accounts: readonly ProviderAccount[]
	onClose: () => void
	onChanged: () => Promise<void>
}

interface LoopbackPollOptions {
	oauthFlow: OauthStartResult | undefined
	resetFlow: () => void
	setOauthFlow: (flow: OauthStartResult | undefined) => void
	onChanged: () => Promise<void>
	onError: (message?: string) => void
}

interface ConnectActionsOptions {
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
	runTask: (task: () => Promise<void>) => Promise<void>
}

const POLL_INTERVAL_MS = 1500
const MAX_POLL_ATTEMPTS = 120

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

function useLoopbackPoll(opts: LoopbackPollOptions) {
	const { oauthFlow, resetFlow, setOauthFlow, onChanged, onError } = opts
	useEffect(() => {
		if (oauthFlow?.mode !== "loopback") {
			return () => undefined
		}
		let cancelled = false
		let remaining = MAX_POLL_ATTEMPTS
		const fail = (message: string) => {
			clearInterval(interval)
			onError(message)
			setOauthFlow(undefined)
		}
		const interval = setInterval(() => {
			remaining -= 1
			if (remaining <= 0) {
				fail("OAuth login timed out")
				return
			}
			void pollOauthStatus(oauthFlow.flowId)
				.then(async (status) => {
					if (cancelled) {
						return
					}
					if (status.status === "completed") {
						clearInterval(interval)
						resetFlow()
						await onChanged()
					} else if (status.status === "failed") {
						fail(status.error ?? "OAuth login failed")
					}
				})
				.catch((error: unknown) => {
					if (!cancelled) {
						fail(error instanceof Error ? error.message : String(error))
					}
				})
		}, POLL_INTERVAL_MS)
		return () => {
			cancelled = true
			clearInterval(interval)
		}
	}, [oauthFlow, onChanged, onError, resetFlow, setOauthFlow])
}

function useConnectActions(opts: ConnectActionsOptions) {
	const handleSaveApiKey = () => {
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
	const handleStartOauth = () => {
		void opts.runTask(async () => {
			const started = await startOauthAccount({ provider: opts.provider, label: opts.label.trim() || undefined })
			opts.setOauthFlow(started)
			if (isNativeShell()) {
				void openExternal(started.authorizeUrl)
			} else {
				window.open(started.authorizeUrl, "_blank", "noopener,noreferrer")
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
	return { handleSaveApiKey, handleStartOauth, handleCompleteClaudeCode }
}

function useConnectForm(onChanged: () => Promise<void>, onError: (message?: string) => void) {
	const [provider, setProvider] = useState<Provider>("claude")
	const [authType, setAuthType] = useState<ProviderAuthType>("oauth")
	const [label, setLabel] = useState("")
	const [apiKey, setApiKey] = useState("")
	const [oauthFlow, setOauthFlow] = useState<OauthStartResult | undefined>(undefined)
	const [oauthCode, setOauthCode] = useState("")
	const { busy, runTask } = useTaskRunner(onError)

	const resetFlow = useCallback(() => {
		setOauthFlow(undefined)
		setOauthCode("")
		setLabel("")
	}, [])
	useLoopbackPoll({ oauthFlow, resetFlow, setOauthFlow, onChanged, onError })

	const fields = { provider, authType, label, apiKey, oauthFlow, oauthCode, busy }
	const actions = useConnectActions({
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
		runTask
	})
	return {
		...fields,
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
		...actions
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
