import { BackgroundTaskRegistry } from "#/background-tasks.ts"
import { compressGzip, compressZstd, fetchWithRetry, HarnessHttpError, parseRetryAfterMs } from "#/http.ts"
import { postOauthToken } from "#/oauth-token.ts"
import { generatePkce, startLoopbackCallbackServer } from "#/oauth.ts"
import { addResponseUsage, emitToolCallExecution, formatResponseErrorEvent, parseJsonRecord } from "#/responses.ts"
import { parseSseStream, type SseEvent } from "#/sse.ts"
import { createServer } from "node:http"
import { createConnection } from "node:net"
import { describe, expect, it } from "vitest"

import type { HarnessToolEnvironment, HarnessToolExecResult, ResponseStreamEvent, ResponseUsage } from "@cantos/core"

describe("parseSseStream", () => {
	it("parses chunked SSE frames with multi-line data and comments", async () => {
		const encoder = new TextEncoder()
		const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(controller) {
				for (const chunk of [
					': keepalive\n\nevent: message_start\ndata: {"a":1}\n',
					"\ndata: line1\ndata: line2\nid: 42\n\n"
				]) {
					controller.enqueue(encoder.encode(chunk))
				}
				controller.close()
			}
		})
		const events = []
		for await (const event of parseSseStream(body)) {
			events.push(event)
		}
		expect(events).toEqual([
			{ event: "message_start", data: '{"a":1}', id: undefined },
			{ event: undefined, data: "line1\nline2", id: "42" }
		])
	})

	it("rejects with abort reason, cancels the stream, and stops yielding buffered or trailing frames on abort", async () => {
		const encoder = new TextEncoder()
		const abortReason = new Error("user cancelled")

		let idleCanceled = false
		const idleController = new AbortController()
		const idleStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(streamController) {
				streamController.enqueue(encoder.encode('data: {"ok":true}\n\ndata: {"truncated":'))
			},
			cancel() {
				idleCanceled = true
			}
		})

		const idleEvents: SseEvent[] = []
		await expect(
			(async () => {
				for await (const event of parseSseStream(idleStream, idleController.signal)) {
					idleEvents.push(event)
					idleController.abort(abortReason)
				}
			})()
		).rejects.toBe(abortReason)
		expect(idleEvents).toEqual([{ event: undefined, data: '{"ok":true}', id: undefined }])
		expect(idleCanceled).toBe(true)

		let multiCanceled = false
		const multiController = new AbortController()
		const multiStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(streamController) {
				streamController.enqueue(encoder.encode('data: {"seq":1}\n\ndata: {"seq":2}\n\n'))
			},
			cancel() {
				multiCanceled = true
			}
		})

		const multiEvents: SseEvent[] = []
		await expect(
			(async () => {
				for await (const event of parseSseStream(multiStream, multiController.signal)) {
					multiEvents.push(event)
					multiController.abort(abortReason)
				}
			})()
		).rejects.toBe(abortReason)
		expect(multiEvents).toEqual([{ event: undefined, data: '{"seq":1}', id: undefined }])
		expect(multiCanceled).toBe(true)

		const eofController = new AbortController()
		const eofStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(streamController) {
				streamController.enqueue(encoder.encode('data: {"seq":1}\n\ndata: {"trailing":true}'))
				streamController.close()
			}
		})

		const eofEvents: SseEvent[] = []
		await expect(
			(async () => {
				for await (const event of parseSseStream(eofStream, eofController.signal)) {
					eofEvents.push(event)
					eofController.abort(abortReason)
				}
			})()
		).rejects.toBe(abortReason)
		expect(eofEvents).toEqual([{ event: undefined, data: '{"seq":1}', id: undefined }])
	})
})

describe("fetchWithRetry & compression", () => {
	it("retries 429 responses using standard Retry-After or getRetryAfterMs and compresses gzip/zstd", async () => {
		let calls = 0
		const mockFetch: typeof fetch = () => {
			calls += 1
			if (calls === 1) {
				return Promise.resolve(new Response("rate limited", { status: 429, headers: { "retry-after": "0" } }))
			}
			return Promise.resolve(new Response("ok", { status: 200 }))
		}
		const response = await fetchWithRetry({
			url: "https://example.test/v1",
			body: "hello",
			fetchImpl: mockFetch,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(calls).toBe(2)
		expect(await response.text()).toBe("ok")
		expect(compressGzip("hello world").byteLength).toBeGreaterThan(0)
		expect(compressZstd("hello world").byteLength).toBeGreaterThan(0)
	})

	it("retries transient network errors and honors custom shouldRetry/getRetryAfterMs hooks", async () => {
		let networkCalls = 0
		const flakyFetch: typeof fetch = () => {
			networkCalls += 1
			if (networkCalls === 1) {
				return Promise.reject(new TypeError("fetch failed"))
			}
			return Promise.resolve(new Response("recovered", { status: 200 }))
		}
		const ok = await fetchWithRetry({
			url: "https://example.test/v1",
			fetchImpl: flakyFetch,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(networkCalls).toBe(2)
		expect(await ok.text()).toBe("recovered")

		let optOutCalls = 0
		const optOutFetch: typeof fetch = () => {
			optOutCalls += 1
			return Promise.resolve(new Response("no retry", { status: 503, headers: { "x-should-retry": "false" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: optOutFetch,
				shouldRetry: (res) => (res.headers.get("x-should-retry") === "false" ? false : undefined),
				retry: { maxRetries: 3, initialDelayMs: 1 }
			})
		).rejects.toBeInstanceOf(HarnessHttpError)
		expect(optOutCalls).toBe(1)

		let customDelayCalls = 0
		const customDelayFetch: typeof fetch = () => {
			customDelayCalls += 1
			return Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after-ms": "500" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: customDelayFetch,
				getRetryAfterMs: (headers) => Number(headers.get("retry-after-ms")),
				retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 100 }
			})
		).rejects.toMatchObject({ status: 429, retryAfterMs: 500 })
		expect(customDelayCalls).toBe(1)
	})

	it("fails fast when Retry-After exceeds maxDelayMs", async () => {
		let calls = 0
		const longRetryFetch: typeof fetch = () => {
			calls += 1
			return Promise.resolve(new Response("quota exhausted", { status: 429, headers: { "retry-after": "3600" } }))
		}
		await expect(
			fetchWithRetry({
				url: "https://example.test/v1",
				fetchImpl: longRetryFetch,
				retry: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 100 }
			})
		).rejects.toMatchObject({ status: 429, retryAfterMs: 3_600_000 })
		expect(calls).toBe(1)
	})

	it("parses Retry-After seconds and HTTP-dates while ignoring blank headers", () => {
		expect(parseRetryAfterMs(new Headers())).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "" }))).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "   " }))).toBeUndefined()
		expect(parseRetryAfterMs(new Headers({ "retry-after": "2.5" }))).toBe(2500)
		const future = new Date(Date.now() + 10_000).toUTCString()
		const parsed = parseRetryAfterMs(new Headers({ "retry-after": future }))
		expect(parsed).toBeGreaterThan(0)
		expect(parsed).toBeLessThanOrEqual(10_500)
	})

	it("cancels retried response bodies, ignores non-finite custom delays, and aborts cleanly during backoff", async () => {
		let canceled = false
		let calls = 0
		const retryFetch: typeof fetch = () => {
			calls += 1
			if (calls === 1) {
				const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
					cancel() {
						canceled = true
					}
				})
				return Promise.resolve(new Response(stream, { status: 503, headers: { "retry-after": "0" } }))
			}
			return Promise.resolve(new Response("ok", { status: 200 }))
		}
		const ok = await fetchWithRetry({
			url: "https://example.test/v1",
			body: compressGzip("payload"),
			fetchImpl: retryFetch,
			getRetryAfterMs: () => Number.NaN,
			retry: { maxRetries: 2, initialDelayMs: 1 }
		})
		expect(calls).toBe(2)
		expect(canceled).toBe(true)
		expect(await ok.text()).toBe("ok")

		const abortDuringBackoff = new AbortController()
		const pending = fetchWithRetry({
			url: "https://example.test/v1",
			signal: abortDuringBackoff.signal,
			fetchImpl: () => Promise.resolve(new Response("busy", { status: 503 })),
			retry: { maxRetries: 3, initialDelayMs: 60_000, maxDelayMs: 60_000 }
		})
		setTimeout(() => abortDuringBackoff.abort(new Error("cancelled")), 10)
		await expect(pending).rejects.toMatchObject({ name: "AbortError" })

		const abortOnResponse = new AbortController()
		const abortedRes = fetchWithRetry({
			url: "https://example.test/v1",
			signal: abortOnResponse.signal,
			fetchImpl: () => {
				abortOnResponse.abort(new Error("stopped"))
				return Promise.resolve(new Response("busy", { status: 503 }))
			},
			retry: { maxRetries: 3, initialDelayMs: 1 }
		})
		await expect(abortedRes).rejects.toThrow("stopped")
	})
})

function sendRawHttpRequest(port: number, rawRequest: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port }, () => {
			socket.write(rawRequest)
		})
		const chunks: Buffer[] = []
		socket.on("data", (chunk) => {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)
		})
		socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
		socket.on("error", reject)
	})
}

describe("OAuth PKCE & BackgroundTaskRegistry", () => {
	it("generates 512-bit PKCE verifier & 256-bit state, accepts loopback callbacks with security headers, and unblocks on close", async () => {
		const pkce = generatePkce()
		expect(pkce.verifier).toHaveLength(86)
		expect(pkce.challenge).toHaveLength(43)
		expect(pkce.state).toHaveLength(43)

		const handle = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "xyz",
			preferredPorts: [0]
		})
		const pending = handle.waitForCallback(5000)
		const notFound = await fetch(`http://127.0.0.1:${handle.port}/favicon.ico`)
		expect(notFound.status).toBe(404)
		expect(notFound.headers.get("connection")).toBe("close")
		const res = await fetch(`${handle.redirectUri}?code=abc123&state=xyz`)
		expect(res.status).toBe(200)
		expect(res.headers.get("cache-control")).toBe("no-store")
		expect(res.headers.get("referrer-policy")).toBe("no-referrer")
		expect(res.headers.get("x-content-type-options")).toBe("nosniff")
		expect(res.headers.get("content-security-policy")).toBe("default-src 'none'")
		const result = await pending
		expect(result.code).toBe("abc123")
		expect(result.state).toBe("xyz")

		const cancelled = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "state-cancel",
			preferredPorts: [0]
		})
		const waiting = cancelled.waitForCallback(60_000)
		await cancelled.close()
		await expect(waiting).rejects.toThrow(/closed/u)

		const timedOut = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "state-timeout"
		})
		await expect(timedOut.waitForCallback(15)).rejects.toThrow(/Timed out/u)
	})

	it("rejects malformed URLs, bad methods, DNS-rebound Host headers, wrong state, and duplicate callbacks", async () => {
		const handle = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "expected-state",
			preferredPorts: [-1, 0]
		})

		const badUrl = await sendRawHttpRequest(
			handle.port,
			`GET //a:b HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\n\r\n`
		)
		expect(badUrl).toContain("HTTP/1.1 400")

		const badBackslashUrl = await sendRawHttpRequest(
			handle.port,
			`GET /\\a:b HTTP/1.1\r\nHost: 127.0.0.1:${handle.port}\r\n\r\n`
		)
		expect(badBackslashUrl).toContain("HTTP/1.1 400")

		const badHost = await sendRawHttpRequest(
			handle.port,
			`GET /auth/callback?code=evil&state=expected-state HTTP/1.1\r\nHost: attacker.example:${handle.port}\r\n\r\n`
		)
		expect(badHost).toContain("HTTP/1.1 403")

		const postRes = await fetch(`${handle.redirectUri}?code=evil&state=expected-state`, { method: "POST" })
		expect(postRes.status).toBe(405)
		expect(postRes.headers.get("allow")).toBe("GET")

		const wrongStateCode = await fetch(`${handle.redirectUri}?code=evil&state=wrong`)
		expect(wrongStateCode.status).toBe(400)

		const wrongStateError = await fetch(`${handle.redirectUri}?error=access_denied&state=wrong`)
		expect(wrongStateError.status).toBe(400)

		const firstOk = await fetch(`${handle.redirectUri}?code=real-code&state=expected-state`)
		expect(firstOk.status).toBe(200)

		const duplicate = await fetch(`${handle.redirectUri}?code=second-code&state=expected-state`)
		expect(duplicate.status).toBe(409)

		await expect(handle.waitForCallback(1000)).resolves.toEqual({ code: "real-code", state: "expected-state" })

		const missingCodeHandle = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "missing-code-state"
		})
		const missingCodeRes = await fetch(`${missingCodeHandle.redirectUri}?state=missing-code-state`)
		expect(missingCodeRes.status).toBe(400)
		expect(await missingCodeRes.text()).toContain("Sign-in failed")
		const afterMissing = await fetch(`${missingCodeHandle.redirectUri}?code=late&state=missing-code-state`)
		expect(afterMissing.status).toBe(409)
		await expect(missingCodeHandle.waitForCallback(1000)).rejects.toThrow(/missing authorization code/u)
	})

	it("closes cleanly despite stalled sockets, enforces idle timeout, and validates server options", async () => {
		await expect(
			startLoopbackCallbackServer({ callbackPath: "auth/callback", expectedState: "ok" })
		).rejects.toThrow(/callbackPath/u)
		await expect(
			startLoopbackCallbackServer({ callbackPath: "/auth/callback", expectedState: "" })
		).rejects.toThrow(/expectedState/u)
		await expect(
			startLoopbackCallbackServer({ callbackPath: "/auth/callback", expectedState: "ok", idleTimeoutMs: 0 })
		).rejects.toThrow(/idleTimeoutMs/u)

		const idle = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "idle-state",
			idleTimeoutMs: 25
		})
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 60)
		})
		await expect(idle.waitForCallback(1000)).rejects.toThrow(/closed/u)

		const stalled = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "stalled-state"
		})
		await expect(stalled.waitForCallback(0)).rejects.toThrow(/timeoutMs/u)
		const socket = createConnection({ host: "127.0.0.1", port: stalled.port }, () => {
			socket.write("GET /auth")
		})
		socket.on("error", () => undefined)
		const startedAt = Date.now()
		await expect(stalled.waitForCallback(20)).rejects.toThrow(/Timed out/u)
		expect(Date.now() - startedAt).toBeLessThan(1000)
		socket.destroy()
	})

	it("backgrounds slow or zero-yield commands, tracks completion, and evicts oldest completed tasks", async () => {
		expect(() => new BackgroundTaskRegistry(-1)).toThrow(RangeError)
		expect(() => new BackgroundTaskRegistry(1.5)).toThrow(RangeError)

		const registry = new BackgroundTaskRegistry(2)
		const pending = new Map<string, (result: HarnessToolExecResult) => void>()
		const env: HarnessToolEnvironment = {
			rootDir: "/tmp",
			exec(command) {
				if (command === "fast-cmd" || command === "inline-cmd") {
					return Promise.resolve({ stdout: `ran:${command}`, stderr: "", exitCode: 0 })
				}
				return new Promise<HarnessToolExecResult>((resolve) => {
					pending.set(command, resolve)
				})
			},
			readFile: () => Promise.resolve(""),
			writeFile: () => Promise.resolve(),
			listFiles: () => Promise.resolve([])
		}

		const fast = await registry.runWithYield(env, "fast-cmd", { yieldAfterMs: 500 })
		expect(fast).toEqual({ completed: true, result: { stdout: "ran:fast-cmd", stderr: "", exitCode: 0 } })

		const inline = await registry.runWithYield(env, "inline-cmd")
		expect(inline).toEqual({ completed: true, result: { stdout: "ran:inline-cmd", stderr: "", exitCode: 0 } })
		// Foreground completions are not stored in the background registry.
		expect(registry.get("task_1")).toBeUndefined()

		const yielded = await registry.runWithYield(env, "slow-cmd", { yieldAfterMs: 5 })
		expect(yielded.completed).toBe(false)
		if (yielded.completed) {
			throw new Error("Expected slow-cmd to yield")
		}
		expect(registry.get(yielded.taskId)?.status).toBe("running")

		const zeroYield = await registry.runWithYield(env, "zero-yield", { yieldAfterMs: 0 })
		expect(zeroYield.completed).toBe(false)
		if (zeroYield.completed) {
			throw new Error("Expected yieldAfterMs: 0 to yield immediately")
		}
		expect(registry.get(zeroYield.taskId)?.status).toBe("running")

		const stillRunning = await registry.runWithYield(env, "still-running", { forceBackground: true })
		expect(stillRunning.completed).toBe(false)
		if (stillRunning.completed) {
			throw new Error("Expected forceBackground to yield immediately")
		}

		const thirdCompleted = await registry.runWithYield(env, "third-cmd", { yieldAfterMs: 0 })
		expect(thirdCompleted.completed).toBe(false)
		if (thirdCompleted.completed) {
			throw new Error("Expected third-cmd to yield immediately")
		}

		pending.get("slow-cmd")?.({ stdout: "ran:slow-cmd", stderr: "", exitCode: 0 })
		pending.get("zero-yield")?.({ stdout: "ran:zero-yield", stderr: "", exitCode: 0 })
		await Promise.resolve()
		await Promise.resolve()
		expect(registry.get(yielded.taskId)).toMatchObject({
			status: "completed",
			stdout: "ran:slow-cmd",
			exitCode: 0
		})
		expect(registry.get(zeroYield.taskId)).toMatchObject({
			status: "completed",
			stdout: "ran:zero-yield",
			exitCode: 0
		})

		// Completing a third task evicts the oldest completed task (slow-cmd) while retaining still-running tasks.
		pending.get("third-cmd")?.({ stdout: "", stderr: "boom", exitCode: 2 })
		await Promise.resolve()
		await Promise.resolve()
		expect(registry.get(yielded.taskId)).toBeUndefined()
		expect(registry.get(zeroYield.taskId)?.status).toBe("completed")
		expect(registry.get(thirdCompleted.taskId)).toMatchObject({ status: "failed", stderr: "boom", exitCode: 2 })
		expect(registry.get(stillRunning.taskId)?.status).toBe("running")

		pending.get("still-running")?.({ stdout: "done", stderr: "", exitCode: 0 })
	})

	it("returns static error HTML on OAuth error callbacks without reflecting error_description", async () => {
		const handle = await startLoopbackCallbackServer({
			callbackPath: "/auth/callback",
			expectedState: "err-state",
			preferredPorts: [0]
		})
		const errRes = await fetch(
			`${handle.redirectUri}?state=err-state&error=access_denied&error_description=%3Cscript%3Exss%0Aline2%3C/script%3E`
		)
		expect(errRes.status).toBe(400)
		const html = await errRes.text()
		expect(html).toContain("Sign-in failed")
		expect(html).not.toContain("<script>")
		expect(html).not.toContain("xss")
		expect(html).not.toContain("line2")
		await expect(handle.waitForCallback(1000)).rejects.toThrow("OAuth login rejected: <script>xss line2</script>")
	})

	it("hardens OAuth token exchange (no redirects, no retries, secret & URL redaction)", async () => {
		let calls = 0
		const captured: { init?: RequestInit } = {}
		const mockOk: typeof fetch = (_input, init) => {
			calls += 1
			captured.init = init
			return Promise.resolve(Response.json({ access_token: "tok" }, { status: 200 }))
		}
		const jsonResult = await postOauthToken({
			url: "https://auth.example.test/oauth/token",
			encoding: "json",
			params: { grant_type: "authorization_code", code: "secret-code-123", code_verifier: "secret-verif-456" },
			errorPrefix: "Token exchange failed",
			fetchImpl: mockOk
		})
		expect(jsonResult).toEqual({ access_token: "tok" })
		expect(calls).toBe(1)
		expect(captured.init?.redirect).toBe("error")

		let failCalls = 0
		const mockError: typeof fetch = () => {
			failCalls += 1
			return Promise.resolve(
				Response.json(
					{
						error: "invalid_grant",
						echo: "code=secret+code/1 verifier=secret-verif-456",
						encoded: "secret%2Bcode%2F1",
						url: "https://user:pass@auth.example.test/oauth/token?refresh_token=rt-999#frag",
						access_token: "leaked-access-token"
					},
					{ status: 503 }
				)
			)
		}
		await expect(
			postOauthToken({
				url: "https://auth.example.test/oauth/token",
				encoding: "form",
				params: {
					grant_type: "authorization_code",
					code: "secret+code/1",
					code_verifier: "secret-verif-456",
					refresh_token: "rt-999"
				},
				errorPrefix: "Token exchange failed",
				fetchImpl: mockError
			})
		).rejects.toThrow(/Token exchange failed \(503\)/u)
		expect(failCalls).toBe(1)

		try {
			await postOauthToken({
				url: "https://auth.example.test/oauth/token",
				encoding: "form",
				params: {
					grant_type: "authorization_code",
					code: "secret+code/1",
					code_verifier: "secret-verif-456",
					refresh_token: "rt-999"
				},
				errorPrefix: "Token exchange failed",
				fetchImpl: mockError
			})
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error)
			expect(msg).not.toContain("secret+code/1")
			expect(msg).not.toContain("secret%2Bcode%2F1")
			expect(msg).not.toContain("secret-verif-456")
			expect(msg).not.toContain("rt-999")
			expect(msg).not.toContain("user:pass")
			expect(msg).not.toContain("#frag")
			expect(msg).not.toContain("leaked-access-token")
			expect(msg).toContain("[REDACTED]")
		}

		await expect(
			postOauthToken({
				url: "https://auth.example.test/oauth/token",
				encoding: "json",
				params: { refresh_token: "rt-secret" },
				errorPrefix: "Token refresh failed",
				fetchImpl: () =>
					Promise.reject(
						new TypeError("fetch failed", {
							cause: new Error("failed https://u:p@auth.example.test/token?refresh_token=rt-secret")
						})
					)
			})
		).rejects.toThrow(
			"Token refresh failed: fetch failed (failed https://auth.example.test/token?refresh_token=%3Credacted%3E)"
		)

		await expect(
			postOauthToken({
				url: "https://auth.example.test/oauth/token",
				encoding: "json",
				params: { code: "c1" },
				errorPrefix: "Token exchange failed",
				fetchImpl: () => Promise.resolve(new Response("not-json-secret-body", { status: 200 }))
			})
		).rejects.toThrow("Token exchange failed: invalid JSON response")

		let redirectedTargetHit = false
		const redirectServer = createServer((req, res) => {
			if (req.url === "/target") {
				redirectedTargetHit = true
				res.writeHead(200).end("{}")
				return
			}
			res.writeHead(302, { location: "/target" }).end()
		})
		await new Promise<void>((resolve) => {
			redirectServer.listen(0, "127.0.0.1", () => resolve())
		})
		try {
			const address = redirectServer.address()
			if (address === null || typeof address === "string") {
				throw new Error("Expected TCP address")
			}
			await expect(
				postOauthToken({
					url: `http://127.0.0.1:${address.port}/oauth/token`,
					encoding: "form",
					params: { grant_type: "authorization_code", code: "one-time-code" },
					errorPrefix: "Token exchange failed"
				})
			).rejects.toThrow(/Token exchange failed/u)
			expect(redirectedTargetHit).toBe(false)
		} finally {
			await new Promise<void>((resolve) => {
				redirectServer.close(() => resolve())
			})
		}
	})
})

describe("shared response helpers", () => {
	it("accumulates usage, parses JSON records, formats errors, and emits tool call lifecycle events", async () => {
		const usage: ResponseUsage = {}
		addResponseUsage(usage, { input_tokens: 10, output_tokens: 5, cached_tokens: 2 })
		addResponseUsage(usage, { input_tokens: 4, output_tokens: 3 })
		expect(usage).toEqual({ input_tokens: 14, output_tokens: 8, cached_tokens: 2 })

		expect(parseJsonRecord('{"key":1}')).toEqual({ key: 1 })
		expect(parseJsonRecord("[1,2]")).toBeUndefined()
		expect(parseJsonRecord("")).toBeUndefined()
		expect(parseJsonRecord("{bad")).toBeUndefined()

		const provider = { type: "claude" as const, model: "claude-opus-5-5" as const, account_id: "acct_1" }

		const events: ResponseStreamEvent[] = []
		const gen = emitToolCallExecution({ callId: "c1", name: "Bash", arguments: "{}" }, provider, () =>
			Promise.resolve({ output: "ok", isError: false })
		)
		let step = await gen.next()
		while (step.done !== true) {
			events.push(step.value)
			step = await gen.next()
		}
		expect(step.value).toEqual({ output: "ok", isError: false })
		expect(events.map((ev) => ev.type)).toEqual([
			"response.output_item.added",
			"response.output_item.done",
			"response.output_item.added",
			"response.output_item.done"
		])

		const ac = new AbortController()
		const run = { responseId: "resp_1", abortSignal: ac.signal }
		expect(formatResponseErrorEvent(run, usage, new Error("boom"))).toEqual({
			type: "response.completed",
			response_id: "resp_1",
			status: "failed",
			usage,
			error: "boom"
		})
		ac.abort()
		expect(formatResponseErrorEvent(run, usage, new Error("boom"))).toEqual({
			type: "response.completed",
			response_id: "resp_1",
			status: "cancelled",
			usage
		})
	})
})
