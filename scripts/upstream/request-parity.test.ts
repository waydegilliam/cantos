import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { describe, expect, it, vi } from "vitest"

import {
	assertRequestParity,
	type CapturedHttpRequest,
	captureFetchRequest,
	decodeJsonRequestBody,
	diffCapturedRequests,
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
})
