import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { describe, expect, it, vi } from "vitest"

import {
	assertFactParity,
	assertRequestParity,
	type CapturedHttpRequest,
	captureFetchRequest,
	decodeJsonRequestBody,
	diffCapturedRequests,
	diffParityFacts,
	extractRequestFacts,
	listenLocal,
	normalizeCapturedRequest,
	readMiseToolVersion,
	runCaptureScript
} from "./index.ts"

describe("upstream request parity normalization and diffing", () => {
	it("normalizes headers, auth secrets, cwd paths, UUIDs, and ISO dates", () => {
		const normalized = normalizeCapturedRequest(
			{
				round: 1,
				method: "post",
				path: "/v1/messages",
				headers: {
					Host: "127.0.0.1:1234",
					"Content-Length": "42",
					"X-Api-Key": "sk-ant-secret",
					Authorization: "Bearer super-secret",
					"Session-Id": "550e8400-e29b-41d4-a716-446655440000"
				},
				body: {
					cwd: "/tmp/my-repo",
					today: "2026-11-30",
					id: "550e8400-e29b-41d4-a716-446655440000"
				}
			},
			{ cwd: "/tmp/my-repo", today: "2026-11-30" }
		)

		expect(normalized.method).toBe("POST")
		expect(normalized.headers).toEqual({
			authorization: "Bearer <token>",
			"session-id": "<uuid>",
			"x-api-key": "<api-key>"
		})
		expect(normalized.body).toEqual({
			cwd: "<cwd>",
			id: "<uuid>",
			today: "<date>"
		})

		const nested = normalizeCapturedRequest(
			{
				round: 1,
				method: "POST",
				path: "/v1/messages",
				headers: {},
				body: { config: "/tmp/my-repo/.claude", repo: "/tmp/my-repo" }
			},
			{ cwd: "/tmp/my-repo", configDir: "/tmp/my-repo/.claude" }
		)
		expect(nested.body).toEqual({ config: "<config-dir>", repo: "<cwd>" })
	})

	it("normalizes both local and UTC calendar dates when today is omitted across timezone boundaries", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-12-01T05:14:25Z"))
		vi.stubEnv("TZ", "America/Los_Angeles")
		try {
			const normalized = normalizeCapturedRequest({
				round: 1,
				method: "POST",
				path: "/v1/messages",
				headers: { "anthropic-beta": "claude-code-20250219" },
				body: {
					localPrompt: "Today's date is 2026-11-30.",
					utcPrompt: "UTC date is 2026-12-01.",
					historical: "cutoff 2025-02-19"
				}
			})
			expect(normalized.body).toEqual({
				historical: "cutoff 2025-02-19",
				localPrompt: "Today's date is <date>.",
				utcPrompt: "UTC date is <date>."
			})
		} finally {
			vi.unstubAllEnvs()
			vi.useRealTimers()
		}
	})

	it("decodes gzip-compressed JSON request bodies", () => {
		const gz = gzipSync(Buffer.from('{"model":"claude-opus-5-5"}   ', "utf8"))
		expect(decodeJsonRequestBody(gz, "gzip")).toEqual({ model: "claude-opus-5-5" })
	})

	it("enforces a strict bidirectional allowlist (fails on undocumented diffs and stale entries)", () => {
		const upstream: CapturedHttpRequest[] = [
			{
				round: 1,
				method: "POST",
				path: "/v1/messages",
				headers: { "anthropic-version": "2023-06-01", "x-app": "cli" },
				body: {
					model: "claude-opus-5-5",
					tools: [{ name: "Read", description: "Read a file" }],
					messages: [{ role: "user", content: "hi" }]
				}
			}
		]
		const emulated: CapturedHttpRequest[] = [
			{
				round: 1,
				method: "POST",
				path: "/v1/messages",
				headers: { "anthropic-version": "2023-06-01" },
				body: {
					model: "claude-opus-5-5",
					tools: [{ name: "Read", description: "Read a file" }],
					messages: [{ role: "user", content: "hi" }]
				}
			}
		]

		const diffs = diffCapturedRequests(upstream, emulated)
		expect([...diffs.keys()]).toEqual(["header:x-app"])

		expect(() => assertRequestParity(diffs, { "header:x-app": "not sent yet" })).not.toThrow()
		expect(() => assertRequestParity(diffs, {})).toThrow(/Undocumented differences \(1\)/u)
		expect(() =>
			assertRequestParity(diffs, {
				"header:x-app": "not sent yet",
				"param:stale_field": "already fixed"
			})
		).toThrow(/Stale allowlist entries \(1\)/u)
	})

	it("reads pinned tool versions from mise.toml and rejects missing tools", () => {
		const dir = mkdtempSync(join(tmpdir(), "cantos-mise-test-"))
		try {
			const tomlPath = join(dir, "mise.toml")
			writeFileSync(
				tomlPath,
				'# [tools]\n# claude = "0.0.0"\n\n[tools]\nclaude = "2.1.325"\n\n[tasks.test]\nrun = "echo ok"\n',
				"utf8"
			)
			expect(readMiseToolVersion(tomlPath, "claude")).toBe("2.1.325")
			expect(() => readMiseToolVersion(tomlPath, "codex")).toThrow(/not pinned/u)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("catches round-2 tool/system drift, unnamed tools, and deduplicates repeated url:path diffs", () => {
		const r1Up: CapturedHttpRequest = {
			round: 1,
			method: "POST",
			path: "/v1/messages?beta=true",
			headers: {},
			body: {
				system: [{ type: "text", text: "sys" }],
				tools: [{ name: "Read", description: "r" }, { type: "web_search" }]
			}
		}
		const r1Em: CapturedHttpRequest = {
			round: 1,
			method: "POST",
			path: "/v1/messages",
			headers: {},
			body: {
				system: [{ type: "text", text: "sys" }],
				tools: [{ name: "Read", description: "r" }]
			}
		}
		const r2Up: CapturedHttpRequest = { ...r1Up, round: 2 }
		const r2Em: CapturedHttpRequest = {
			...r1Em,
			round: 2,
			body: {
				system: [{ type: "text", text: "mutated" }],
				tools: [{ name: "Read", description: "changed" }]
			}
		}

		const diffs = diffCapturedRequests([r1Up, r2Up], [r1Em, r2Em])
		expect([...diffs.keys()].toSorted()).toEqual([
			"r2:system:0",
			"r2:tool:Read:schema",
			"tool:web_search",
			"url:path"
		])
	})

	it("reports diffs when system or input is non-array on one or both sides", () => {
		const up: CapturedHttpRequest = {
			round: 1,
			method: "POST",
			path: "/v1/responses",
			headers: {},
			body: { system: "plain prompt", input: "hello" }
		}
		const em: CapturedHttpRequest = {
			round: 1,
			method: "POST",
			path: "/v1/responses",
			headers: {},
			body: { system: [], input: "world" }
		}

		const diffs = diffCapturedRequests([up], [em])
		expect([...diffs.keys()].toSorted()).toEqual(["param:input", "param:system"])
	})

	it("captures and normalizes outgoing fetch requests while preserving raw headers and compressed body", () => {
		const gz = gzipSync(Buffer.from('{"cwd":"/workspace/app"}', "utf8"))
		const captured = captureFetchRequest(
			"https://api.example.test/v1/messages?beta=true",
			{
				method: "POST",
				headers: { "X-Api-Key": "secret", "content-encoding": "gzip", "Custom-Header": "val" },
				body: gz
			},
			{ round: 1, cwd: "/workspace" }
		)
		expect(captured.url).toBe("https://api.example.test/v1/messages?beta=true")
		expect(captured.headers["Custom-Header"]).toBe("val")
		expect(captured.rawBody).toBe(gz)
		expect(captured.normalized).toEqual({
			round: 1,
			method: "POST",
			path: "/v1/messages?beta=true",
			headers: { "content-encoding": "gzip", "custom-header": "val", "x-api-key": "<api-key>" },
			body: { cwd: "<cwd>/app" }
		})
	})

	it("responds 500 instead of hanging when a listenLocal capture handler throws", async () => {
		const { server, port } = await listenLocal(() => Promise.reject(new Error("boom")))
		try {
			const res = await fetch(`http://127.0.0.1:${port}/test`)
			expect(res.status).toBe(500)
			expect(await res.text()).toBe("boom")
		} finally {
			await new Promise<void>((resolve) => {
				server.close(() => resolve())
			})
		}
	})

	it("runs capture scripts only when invoked directly and writes formatted fixture JSON", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cantos-capture-script-"))
		const outPath = join(dir, "upstream", "requests.json")
		const capture = vi.fn(() =>
			Promise.resolve({
				harness: "claude",
				cliVersion: "2.1.325",
				model: "claude-sonnet-4-6",
				prompt: "hi",
				captureFlags: ["--print"],
				requests: []
			})
		)
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
		try {
			const skipped = await runCaptureScript({
				scriptPath: join(dir, "other-script.ts"),
				outPath,
				capture
			})
			expect(skipped).toBe(false)
			expect(capture).not.toHaveBeenCalled()
			expect(existsSync(outPath)).toBe(false)

			const [, invokedPath] = process.argv
			expect(invokedPath).toBeDefined()
			if (invokedPath !== undefined) {
				const ran = await runCaptureScript({
					scriptPath: invokedPath,
					outPath,
					capture
				})
				expect(ran).toBe(true)
				expect(capture).toHaveBeenCalledOnce()
				expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual({
					harness: "claude",
					cliVersion: "2.1.325",
					model: "claude-sonnet-4-6",
					prompt: "hi",
					captureFlags: ["--print"],
					requests: []
				})
				expect(logSpy).toHaveBeenCalledWith(`Captured 0 claude rounds (2.1.325) -> ${outPath}`)
			}
		} finally {
			logSpy.mockRestore()
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("scrubs host-volatile fields (OS/shell/commit/device_id/stainless headers), custom stripText snippets, and non-alphanumeric cwd slugs", () => {
		const noticeA = "\n\nPlatform-specific heredoc notice."
		const noticeB = "\n- Platform-specific containers bullet."
		const normalized = normalizeCapturedRequest(
			{
				round: 1,
				method: "POST",
				path: "/v1/messages?beta=true",
				headers: {
					"X-Stainless-Arch": "arm64",
					"X-Stainless-OS": "MacOS",
					"X-Stainless-Runtime-Version": "v26.12.1"
				},
				body: {
					slug: "/private/var/folders/cs/_km3_temp/work".replaceAll(/[^a-zA-Z0-9]/gu, "-"),
					env: "# Environment\n - Platform: darwin\n - Shell: zsh\n - OS Version: Darwin 27.0.0\nToday's date is 2026-11-30.",
					git: "Recent commits:\n811acbc init",
					user_id: JSON.stringify({ device_id: "a".repeat(64), session_id: "s1" }),
					bash: `Executes a bash command.${noticeA}\n\n- item${noticeB}\n- next`
				}
			},
			{ cwd: "/private/var/folders/cs/_km3_temp/work", scrubHost: true, stripText: [noticeA, noticeB] }
		)

		expect(normalized.headers).toEqual({
			"x-stainless-arch": "<arch>",
			"x-stainless-os": "<os>",
			"x-stainless-runtime-version": "<runtime-version>"
		})
		expect(normalized.body).toEqual({
			bash: "Executes a bash command.\n\n- item\n- next",
			env: "# Environment\n - Platform: <host>\n - Shell: <host>\n - OS Version: <host>\nToday's date is <date>.",
			git: "Recent commits:\n<commit> init",
			slug: "<cwd-slug>",
			user_id: JSON.stringify({ device_id: "<device-id>", session_id: "s1" })
		})
	})

	it("extracts NanoCode-style semantic facts, isolates billing headers, detects history mutation, and enforces value-pinned diffs", () => {
		const baseHeaders = { "anthropic-beta": "b-flag,a-flag", "x-app": "cli" }
		const r1: CapturedHttpRequest = {
			round: 1,
			method: "POST",
			path: "/v1/messages?beta=true",
			headers: baseHeaders,
			body: {
				model: "claude-opus-5-5",
				metadata: { user_id: JSON.stringify({ device_id: "abc", account_uuid: "", session_id: "s1" }) },
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.346.95f; cc_entrypoint=sdk-cli;"
					},
					{ type: "text", text: "Identity", cache_control: { type: "ephemeral" } }
				],
				tools: [{ name: "Read", description: "r" }],
				messages: [
					{ role: "user", content: [{ type: "text", text: "Run the steps." }] },
					{
						role: "system",
						content: [{ type: "text", text: "# Environment", cache_control: { type: "ephemeral" } }],
						output_config: { effort: "medium" }
					}
				]
			}
		}
		const r2Messages = [
			{ role: "user", content: [{ type: "text", text: "Run the steps." }] },
			{ role: "system", content: "# Environment", output_config: { effort: "medium" } },
			{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] },
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "t1",
						content: "1\thi",
						cache_control: { type: "ephemeral" }
					}
				]
			}
		]
		const r2: CapturedHttpRequest = {
			round: 2,
			method: "POST",
			path: "/v1/messages?beta=true",
			headers: baseHeaders,
			body: {
				...r1.body,
				messages: r2Messages
			}
		}

		const upstreamFacts = extractRequestFacts([r1, r2], { prompt: "Run the steps.", prefix: "opus: " })
		expect(upstreamFacts["opus: header:anthropic-beta"]).toBe("a-flag,b-flag")
		expect(upstreamFacts["opus: system:billing-header"]).toBe(
			"x-anthropic-billing-header: cc_version=2.1.346.<hash>; cc_entrypoint=sdk-cli;"
		)
		expect(upstreamFacts["opus: system"]).toBe("1")
		expect(upstreamFacts["opus: system[0]"]).toBe("Identity")
		expect(upstreamFacts["opus: cache markers"]).toBe("system[0] message[last][0]")
		expect(upstreamFacts["opus: m0.user[0].text"]).toBe("prompt")
		expect(upstreamFacts["opus: r0.history"]).toBeUndefined()
		expect(upstreamFacts["opus: r1.history"]).toBeUndefined()

		const emulatedR1: CapturedHttpRequest = {
			...r1,
			body: {
				...r1.body,
				system: [{ type: "text", text: "Identity", cache_control: { type: "ephemeral" } }]
			}
		}
		const emulatedR2: CapturedHttpRequest = {
			...r2,
			body: {
				...r2.body,
				system: [{ type: "text", text: "Identity", cache_control: { type: "ephemeral" } }]
			}
		}
		const emulatedFacts = extractRequestFacts([emulatedR1, emulatedR2], {
			prompt: "Run the steps.",
			prefix: "opus: "
		})
		const found = diffParityFacts(upstreamFacts, emulatedFacts)
		expect(Object.keys(found)).toEqual(["opus: system:billing-header"])

		expect(() =>
			assertFactParity(found, {
				"opus: system:billing-header": {
					reason: "subscription only",
					upstream: "x-anthropic-billing-header: cc_version=2.1.346.<hash>; cc_entrypoint=sdk-cli;",
					emulated: "<absent>"
				}
			})
		).not.toThrow()

		// Fails on undocumented (+), changed (~), and stale (-) entries
		expect(() => assertFactParity(found, {})).toThrow(/\+ opus: system:billing-header/u)
		expect(() =>
			assertFactParity(found, {
				"opus: system:billing-header": { reason: "old", upstream: "stale-value", emulated: "<absent>" }
			})
		).toThrow(/~ opus: system:billing-header/u)
		expect(() =>
			assertFactParity(found, {
				"opus: system:billing-header": {
					reason: "subscription only",
					upstream: "x-anthropic-billing-header: cc_version=2.1.346.<hash>; cc_entrypoint=sdk-cli;",
					emulated: "<absent>"
				},
				"opus: stale:key": { reason: "fixed", upstream: "a", emulated: "b" }
			})
		).toThrow(/- opus: stale:key/u)

		// Detects prefix mutation across rounds
		const mutatedR2: CapturedHttpRequest = {
			...r2,
			body: {
				...r2.body,
				messages: [{ role: "user", content: [{ type: "text", text: "MUTATED" }] }, ...r2Messages.slice(1)]
			}
		}
		const mutatedFacts = extractRequestFacts([r1, mutatedR2], { prompt: "Run the steps." })
		expect(mutatedFacts["r0.history"]).toBe("message 0 changes later")
	})
})
