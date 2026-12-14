import { hash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { buffer } from "node:stream/consumers"
import { isDeepStrictEqual } from "node:util"

import { buildClaudeSseFrames, readDarwinBashNotices } from "./capture-claude.ts"
import {
	decodeJsonRequestBody,
	isPlainRecord,
	listenLocal,
	readCliVersion,
	runCli,
	runWithCaptureDirs,
	writeSseResponse
} from "./index.ts"

const PKG_ROOT = resolve(import.meta.dirname, "../../packages/harness-claude")
const MANIFEST_PATH = join(PKG_ROOT, "prompts/upstream.json")
const BYPASS_PREFIX = "While bypass permissions mode is active:\n\n"

interface UpstreamManifestArtifact {
	path: string
	sha256: string
}

interface UpstreamManifest {
	package: string
	version: string
	model: string
	capture_flags: string[]
	profiles: Record<string, string[]>
	bash_first_models: string[]
	tool_profiles: Record<string, string>
	artifacts: UpstreamManifestArtifact[]
	scope: string
}

function asString(value: unknown, label: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`Expected string for ${label}`)
	}
	return value
}

function asStringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new TypeError(`Expected string[] for ${label}`)
	}
	return value.filter((item): item is string => typeof item === "string")
}

function parseManifest(raw: unknown): UpstreamManifest {
	if (!isPlainRecord(raw)) {
		throw new TypeError("prompts/upstream.json must be a JSON object")
	}
	const profiles: Record<string, string[]> = {}
	if (!isPlainRecord(raw.profiles)) {
		throw new TypeError("prompts/upstream.json profiles must be an object")
	}
	for (const [key, val] of Object.entries(raw.profiles)) {
		profiles[key] = asStringArray(val, `profiles.${key}`)
	}
	const toolProfiles: Record<string, string> = {}
	if (!isPlainRecord(raw.tool_profiles)) {
		throw new TypeError("prompts/upstream.json tool_profiles must be an object")
	}
	for (const [key, val] of Object.entries(raw.tool_profiles)) {
		toolProfiles[key] = asString(val, `tool_profiles.${key}`)
	}
	if (!Array.isArray(raw.artifacts)) {
		throw new TypeError("prompts/upstream.json artifacts must be an array")
	}
	const artifacts: UpstreamManifestArtifact[] = raw.artifacts.map((entry, idx) => {
		if (!isPlainRecord(entry)) {
			throw new TypeError(`prompts/upstream.json artifacts[${idx}] must be an object`)
		}
		return {
			path: asString(entry.path, `artifacts[${idx}].path`),
			sha256: asString(entry.sha256, `artifacts[${idx}].sha256`)
		}
	})
	return {
		package: asString(raw.package, "package"),
		version: asString(raw.version, "version"),
		model: asString(raw.model, "model"),
		capture_flags: asStringArray(raw.capture_flags, "capture_flags"),
		profiles,
		bash_first_models: asStringArray(raw.bash_first_models, "bash_first_models"),
		tool_profiles: toolProfiles,
		artifacts,
		scope: asString(raw.scope, "scope")
	}
}

interface VerifyArtifactsOptions {
	write?: boolean
}

interface VerifyArtifactsReport {
	version: string
	cliVersion: string
	systemBlocksVerified: number
	modelSystemsVerified: number
	toolsVerified: number
	bashFirstModels: string[]
}

function sha256Hex(bytes: Buffer): string {
	return hash("sha256", bytes, "hex")
}

function captureFirstMessagesBody(model: string, extraFlags: readonly string[]): Promise<Record<string, unknown>> {
	return runWithCaptureDirs(
		{ ws: "cantos-claude-verify-ws-", cfg: "cantos-claude-verify-cfg-" },
		async ({ workspaceDir, configDir }) => {
			const state: { firstBody?: Record<string, unknown> } = {}
			const { server, port } = await listenLocal(async (req, res) => {
				const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1")
				const raw = await buffer(req)
				const contentEncoding =
					typeof req.headers["content-encoding"] === "string" ? req.headers["content-encoding"] : undefined
				const body = decodeJsonRequestBody(raw, contentEncoding)
				if (req.method === "POST" && pathname === "/v1/messages") {
					state.firstBody ??= body
					const frames = buildClaudeSseFrames({
						model,
						blocks: [{ type: "text", text: "captured" }],
						stopReason: "end_turn",
						counter: 1
					})
					writeSseResponse(res, frames)
					return
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end(JSON.stringify({ input_tokens: 1 }))
			})
			try {
				await runCli(
					"claude",
					[
						"-p",
						"Return captured.",
						"--model",
						model,
						"--no-session-persistence",
						"--output-format",
						"json",
						"--setting-sources",
						"",
						"--settings",
						"{}",
						"--strict-mcp-config",
						"--mcp-config",
						'{"mcpServers":{}}',
						"--no-chrome",
						"--disable-slash-commands",
						"--exclude-dynamic-system-prompt-sections",
						...extraFlags
					],
					{
						cwd: workspaceDir,
						env: {
							PATH: process.env.PATH,
							HOME: configDir,
							TERM: "dumb",
							SHELL: "/bin/bash",
							LANG: "C.UTF-8",
							ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
							ANTHROPIC_API_KEY: "local-capture-fixture",
							CLAUDE_CONFIG_DIR: configDir,
							CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
							CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
							DISABLE_AUTOUPDATER: "1",
							ENABLE_TOOL_SEARCH: "false"
						},
						timeoutMs: 45_000
					}
				)
			} finally {
				server.close()
			}
			if (state.firstBody === undefined) {
				throw new Error(`claude sent no /v1/messages request for ${model} (${extraFlags.join(" ")})`)
			}
			return state.firstBody
		}
	)
}

function canonicalizeToolForCrossPlatform(
	tool: Record<string, unknown>,
	darwinNotices: readonly string[]
): Record<string, unknown> {
	if (tool.name !== "Bash" || typeof tool.description !== "string" || process.platform !== "darwin") {
		return tool
	}
	let { description } = tool
	for (const notice of darwinNotices) {
		if (!description.includes(notice)) {
			throw new Error("Live darwin Claude Bash description is missing expected macOS-only notices")
		}
		description = description.replace(notice, "")
	}
	return { ...tool, description }
}

function indexTools(body: Record<string, unknown>): Map<string, Record<string, unknown>> {
	const map = new Map<string, Record<string, unknown>>()
	if (!Array.isArray(body.tools)) {
		return map
	}
	for (const tool of body.tools) {
		if (isPlainRecord(tool) && typeof tool.name === "string") {
			map.set(tool.name, tool)
		}
	}
	return map
}

function collectMessageTexts(body: Record<string, unknown>): string[] {
	const texts: string[] = []
	if (!Array.isArray(body.messages)) {
		return texts
	}
	for (const msg of body.messages) {
		if (!isPlainRecord(msg)) {
			// Skip malformed entries.
		} else if (typeof msg.content === "string") {
			texts.push(msg.content)
		} else if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (isPlainRecord(block) && typeof block.text === "string") {
					texts.push(block.text)
				}
			}
		}
	}
	return texts
}

interface BashFirstArtifact {
	bypass: string
	dedicated_tools: string
	models: { model: string; steer: string }[]
}

interface ModelArtifactsResult {
	bashFirst: BashFirstArtifact
	modelSystems: Record<string, unknown[]>
}

interface ExtractModelArtifactsInput {
	models: readonly string[]
	defaultModel: string
	defaultSystemBlocks: readonly unknown[]
	defaultBashLines: readonly string[]
}

async function extractModelArtifacts(input: ExtractModelArtifactsInput): Promise<ModelArtifactsResult> {
	const removedLines = new Set<string>()
	const steers: { model: string; steer: string }[] = []
	const rawSystems = new Map<string, unknown[]>()

	for (const model of input.models) {
		const body = await captureFirstMessagesBody(model, ["--dangerously-skip-permissions"])
		if (!Array.isArray(body.system)) {
			throw new TypeError(`Missing system blocks in capture for ${model}`)
		}
		const blocks = body.system.slice(1)
		if (model === input.defaultModel && !isDeepStrictEqual(blocks, input.defaultSystemBlocks)) {
			throw new Error(`Bypass mode altered core system blocks for default model ${model}`)
		}
		rawSystems.set(model, blocks)
		const bashTool = indexTools(body).get("Bash")
		if (bashTool === undefined || typeof bashTool.description !== "string") {
			throw new Error(`Missing Bash tool in bypass capture for ${model}`)
		}
		const bashLines = bashTool.description.split("\n")
		const removed = input.defaultBashLines.filter((line) => !bashLines.includes(line))
		const added = bashLines.filter((line) => !input.defaultBashLines.includes(line))
		if (added.length > 0) {
			throw new Error(`Bypass mode added unexpected Bash description lines for ${model}`)
		}
		const notes = collectMessageTexts(body).filter((text) => text.includes(BYPASS_PREFIX))
		if (notes.length > 1 || removed.length !== notes.length) {
			throw new Error(
				`Bypass note count (${notes.length}) and removed Bash line count (${removed.length}) disagree for ${model}`
			)
		}
		const [firstNote] = notes
		const [firstRemoved] = removed
		if (firstNote !== undefined && firstRemoved !== undefined) {
			removedLines.add(firstRemoved)
			const afterBypass = firstNote.split(BYPASS_PREFIX)[1] ?? ""
			const steer = afterBypass.split("\n\n")[0] ?? ""
			steers.push({ model, steer })
		}
	}

	const [dedicatedTools] = removedLines
	if (removedLines.size !== 1 || dedicatedTools === undefined) {
		throw new Error(`Expected exactly 1 shared dedicated-tools Bash line, found ${removedLines.size}`)
	}
	const modelSystems: Record<string, unknown[]> = {}
	for (const model of [...rawSystems.keys()].toSorted()) {
		const blocks = rawSystems.get(model)
		if (blocks !== undefined) {
			modelSystems[model] = blocks
		}
	}
	return {
		bashFirst: { bypass: BYPASS_PREFIX, dedicated_tools: dedicatedTools, models: steers },
		modelSystems
	}
}

/**
 * Verifies (or refreshes when `write: true`) vendored Claude Code system prompts,
 * bash-first steering, and tool schemas directly against the Mise-pinned `claude` CLI.
 */
async function verifyClaudeUpstreamArtifacts(opts: VerifyArtifactsOptions = {}): Promise<VerifyArtifactsReport> {
	const manifest = parseManifest(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")))
	const cliVersion = readCliVersion("claude")
	if (!cliVersion.includes(manifest.version)) {
		throw new Error(`Installed claude (${cliVersion}) does not match pinned version ${manifest.version}`)
	}

	const profileBodies = new Map<string, Record<string, unknown>>()
	for (const [profile, flags] of Object.entries(manifest.profiles)) {
		profileBodies.set(profile, await captureFirstMessagesBody(manifest.model, flags))
	}

	const fullBody = profileBodies.get("full")
	if (fullBody === undefined || !Array.isArray(fullBody.system)) {
		throw new Error("Missing full profile capture or system blocks")
	}
	const systemBlocks = fullBody.system.slice(1)
	for (const [profile, body] of profileBodies) {
		if (!Array.isArray(body.system) || !isDeepStrictEqual(body.system.slice(1), systemBlocks)) {
			throw new Error(`Core system blocks differ in profile "${profile}"`)
		}
	}

	const darwinNotices = readDarwinBashNotices()
	const bashPlatform: unknown = JSON.parse(readFileSync(join(PKG_ROOT, "prompts/bash-platform.json"), "utf8"))
	const catalogs = new Map<string, Map<string, Record<string, unknown>>>()
	for (const [profile, body] of profileBodies) {
		catalogs.set(profile, indexTools(body))
	}
	const tools: Record<string, unknown>[] = []
	for (const name of Object.keys(manifest.tool_profiles).toSorted()) {
		const profile = manifest.tool_profiles[name]
		const tool = profile === undefined ? undefined : catalogs.get(profile)?.get(name)
		if (tool === undefined) {
			throw new Error(`Tool "${name}" missing from profile "${String(profile)}"`)
		}
		tools.push(canonicalizeToolForCrossPlatform(tool, darwinNotices))
	}

	const fullBash = catalogs.get("full")?.get("Bash")
	if (fullBash === undefined || typeof fullBash.description !== "string") {
		throw new Error("Missing Bash description in full profile")
	}
	const { bashFirst, modelSystems } = await extractModelArtifacts({
		models: manifest.bash_first_models,
		defaultModel: manifest.model,
		defaultSystemBlocks: systemBlocks,
		defaultBashLines: fullBash.description.split("\n")
	})

	const expectedArtifacts: Record<string, unknown> = {
		"prompts/claude-code-system.json": modelSystems,
		"prompts/bash-first.json": bashFirst,
		"prompts/bash-platform.json": bashPlatform,
		"tools/upstream.json": tools
	}

	for (const entry of manifest.artifacts) {
		const targetPath = join(PKG_ROOT, entry.path)
		const expected = expectedArtifacts[entry.path]
		if (expected === undefined) {
			throw new Error(`Unexpected manifest artifact entry: ${entry.path}`)
		}
		if (opts.write === true) {
			const serialized = Buffer.from(`${JSON.stringify(expected, undefined, 2)}\n`, "utf8")
			writeFileSync(targetPath, serialized)
			entry.sha256 = sha256Hex(serialized)
		}
		const actualBytes = readFileSync(targetPath)
		const actualJson: unknown = JSON.parse(actualBytes.toString("utf8"))
		if (sha256Hex(actualBytes) !== entry.sha256 || !isDeepStrictEqual(actualJson, expected)) {
			throw new Error(`Upstream artifact differs from live claude ${manifest.version}: ${entry.path}`)
		}
	}
	if (opts.write === true) {
		writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, undefined, 2)}\n`, "utf8")
	}

	return {
		version: manifest.version,
		cliVersion,
		systemBlocksVerified: systemBlocks.length,
		modelSystemsVerified: Object.keys(modelSystems).length,
		toolsVerified: tools.length,
		bashFirstModels: bashFirst.models.map((entry) => entry.model)
	}
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
	const write = process.argv.includes("--write")
	const report = await verifyClaudeUpstreamArtifacts({ write })
	console.log(JSON.stringify(report, undefined, 2))
}

export { verifyClaudeUpstreamArtifacts }
