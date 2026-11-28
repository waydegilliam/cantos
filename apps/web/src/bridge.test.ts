import { afterEach, describe, expect, it, vi } from "vitest"

import { isNativeShell, openExternal, ping, setAttentionCount } from "./bridge"

function stubBridge(postMessage: ReturnType<typeof vi.fn>) {
	vi.stubGlobal("webkit", {
		messageHandlers: {
			cantosBridge: { postMessage }
		}
	})
}

describe("bridge availability", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("reports unavailable when webkit handler is missing", async () => {
		vi.stubGlobal("webkit", undefined)
		expect(isNativeShell()).toBe(false)
		await expect(ping()).rejects.toThrow("Cantos native bridge is unavailable")
	})
})

describe("bridge calls", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("forwards ping and validates response", async () => {
		const postMessage = vi.fn((request: { method: string; params?: Record<string, unknown> }) =>
			Promise.resolve({
				pong: true,
				shell: "swift-wkwebview",
				appVersion: "0.1.0",
				osVersion: "macOS 15.0",
				echo: request.params?.message,
				timestamp: "2026-11-28T00:00:00Z"
			})
		)
		stubBridge(postMessage)

		expect(isNativeShell()).toBe(true)
		const response = await ping("test-echo")
		expect(response.pong).toBe(true)
		expect(response.echo).toBe("test-echo")
	})

	it("forwards openExternal and clamps setAttentionCount", async () => {
		const postMessage = vi.fn(() => Promise.resolve({ ok: true }))
		stubBridge(postMessage)

		await openExternal("https://linear.app")
		expect(postMessage).toHaveBeenCalledWith({
			method: "openExternal",
			params: { url: "https://linear.app" }
		})

		await setAttentionCount(-3.7)
		expect(postMessage).toHaveBeenCalledWith({
			method: "setAttentionCount",
			params: { count: 0 }
		})
	})
})
