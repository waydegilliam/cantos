interface PingResult {
	pong: boolean
	shell: "swift-wkwebview"
	appVersion: string
	osVersion: string
	echo?: string
	timestamp: string
}

interface BridgeRequest {
	method: "ping" | "openExternal" | "setAttentionCount"
	params?: Record<string, unknown>
}

interface WebKitMessageHandler {
	postMessage: (message: BridgeRequest) => Promise<unknown>
}

interface WebKitNamespace {
	messageHandlers?: {
		cantosBridge?: WebKitMessageHandler
	}
}

declare global {
	var webkit: WebKitNamespace | undefined
}

function getBridgeHandler(): WebKitMessageHandler | undefined {
	return globalThis.webkit?.messageHandlers?.cantosBridge
}

/** Returns true when running inside the native Swift WKWebView shell. */
function isNativeShell(): boolean {
	return getBridgeHandler() !== undefined
}

function isPingResult(value: unknown): value is PingResult {
	if (typeof value !== "object" || value === null) {
		return false
	}
	return (
		"pong" in value &&
		typeof value.pong === "boolean" &&
		"shell" in value &&
		value.shell === "swift-wkwebview" &&
		"appVersion" in value &&
		typeof value.appVersion === "string" &&
		"osVersion" in value &&
		typeof value.osVersion === "string" &&
		"timestamp" in value &&
		typeof value.timestamp === "string"
	)
}

function invokeBridge(request: BridgeRequest): Promise<unknown> {
	const handler = getBridgeHandler()
	if (!handler) {
		return Promise.reject(new Error(`Cantos native bridge is unavailable for "${request.method}"`))
	}
	// oxlint-disable-next-line unicorn/require-post-message-target-origin -- WKScriptMessageHandler.postMessage takes 1 arg
	return handler.postMessage(request)
}

/** Sends a round-trip health ping to the native Swift shell. */
async function ping(message?: string): Promise<PingResult> {
	const result = await invokeBridge({
		method: "ping",
		params: message === undefined ? undefined : { message }
	})
	if (!isPingResult(result)) {
		throw new Error("Invalid ping response from Cantos native bridge")
	}
	return result
}

/** Opens an external URL in the user's default macOS browser via the native shell. */
async function openExternal(url: string): Promise<void> {
	await invokeBridge({
		method: "openExternal",
		params: { url }
	})
}

/** Updates the macOS Dock attention badge count via the native shell. */
async function setAttentionCount(count: number): Promise<void> {
	await invokeBridge({
		method: "setAttentionCount",
		params: { count: Math.max(0, Math.trunc(count)) }
	})
}

export { isNativeShell, openExternal, ping, setAttentionCount }
export type { PingResult }
