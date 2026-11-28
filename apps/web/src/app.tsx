import { useState } from "react"

import {
	isNativeShell,
	openExternal,
	ping,
	type PingResult,
	setAttentionCount as setNativeAttentionCount
} from "./bridge"

interface PingSnapshot {
	result: PingResult
	latencyMs: number
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function ShellHeader({ nativeShell }: { nativeShell: boolean }) {
	const badgeClassName = nativeShell
		? "rounded-full bg-emerald-500/15 px-3 py-1 text-xs font-medium text-emerald-300 ring-1 ring-emerald-500/30"
		: "rounded-full bg-amber-500/15 px-3 py-1 text-xs font-medium text-amber-300 ring-1 ring-amber-500/30"

	return (
		<header className="flex items-center justify-between border-b border-zinc-800 pb-4">
			<div>
				<h1 className="text-2xl font-semibold tracking-tight text-zinc-50">Cantos</h1>
				<p className="text-sm text-zinc-400">SwiftUI + WKWebView shell</p>
			</div>
			<span className={badgeClassName}>{nativeShell ? "Swift Shell Connected" : "Browser Preview"}</span>
		</header>
	)
}

function PingCard() {
	const [pingSnapshot, setPingSnapshot] = useState<PingSnapshot | undefined>(undefined)
	const [pingError, setPingError] = useState<string | undefined>(undefined)
	const [isPinging, setIsPinging] = useState(false)

	async function runPing() {
		setIsPinging(true)
		setPingError(undefined)
		const startedAt = performance.now()
		try {
			const result = await ping("hello from webview")
			setPingSnapshot({ result, latencyMs: Math.round((performance.now() - startedAt) * 10) / 10 })
		} catch (error) {
			setPingError(formatError(error))
		} finally {
			setIsPinging(false)
		}
	}

	return (
		<section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
			<div className="flex items-center justify-between gap-4">
				<h2 className="text-sm font-medium text-zinc-100">Native Bridge</h2>
				<button
					type="button"
					disabled={isPinging}
					onClick={() => {
						void runPing()
					}}
					className="rounded-lg bg-zinc-100 px-3.5 py-1.5 text-sm font-medium text-zinc-950 transition hover:bg-white disabled:opacity-50"
				>
					{isPinging ? "Pinging..." : "Ping Native Shell"}
				</button>
			</div>
			{pingError !== undefined && (
				<p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
					{pingError}
				</p>
			)}
			{pingSnapshot !== undefined && (
				<pre className="overflow-x-auto rounded-lg bg-zinc-950 p-3 text-xs text-zinc-300">
					{JSON.stringify({ ...pingSnapshot.result, latencyMs: pingSnapshot.latencyMs }, undefined, 2)}
				</pre>
			)}
		</section>
	)
}

function DockBadgeCard({ onError }: { onError: (message: string | undefined) => void }) {
	const [attentionCount, setAttentionCount] = useState(0)
	const buttonClassName = "rounded-lg border border-zinc-700 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800"

	async function update(nextCount: number) {
		const clamped = Math.max(0, nextCount)
		setAttentionCount(clamped)
		onError(undefined)
		try {
			await setNativeAttentionCount(clamped)
		} catch (error) {
			onError(formatError(error))
		}
	}

	return (
		<div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
			<h2 className="text-sm font-medium text-zinc-100">Dock Badge ({attentionCount})</h2>
			<div className="flex items-center gap-2">
				<button type="button" onClick={() => void update(attentionCount - 1)} className={buttonClassName}>
					-
				</button>
				<button type="button" onClick={() => void update(attentionCount + 1)} className={buttonClassName}>
					+
				</button>
				<button type="button" onClick={() => void update(0)} className={buttonClassName}>
					Clear
				</button>
			</div>
		</div>
	)
}

function ExternalLinkCard({ onError }: { onError: (message: string | undefined) => void }) {
	async function handleOpen() {
		onError(undefined)
		try {
			await openExternal("https://linear.app")
		} catch (error) {
			onError(formatError(error))
		}
	}

	return (
		<div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
			<h2 className="text-sm font-medium text-zinc-100">External Links</h2>
			<button
				type="button"
				onClick={() => {
					void handleOpen()
				}}
				className="rounded-lg border border-zinc-700 px-3.5 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800"
			>
				Open linear.app
			</button>
		</div>
	)
}

function App() {
	const [statusMessage, setStatusMessage] = useState<string | undefined>(undefined)

	return (
		<main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-6 px-6 py-12">
			<ShellHeader nativeShell={isNativeShell()} />
			<PingCard />
			<section className="grid gap-4 sm:grid-cols-2">
				<DockBadgeCard onError={setStatusMessage} />
				<ExternalLinkCard onError={setStatusMessage} />
			</section>
			{statusMessage !== undefined && <p className="text-xs text-amber-300">{statusMessage}</p>}
		</main>
	)
}

export { App }
