import { Bash, InMemoryFs } from "just-bash"
import path from "node:path"

import type { HarnessToolEnvironment, HarnessToolExecResult } from "@cantos/core"

const DEFAULT_ROOT = "/vault"
const MAX_OUTPUT_BYTES = 64 * 1024

function truncateOutput(text: string): string {
	if (text.length <= MAX_OUTPUT_BYTES) {
		return text
	}
	return `${text.slice(0, MAX_OUTPUT_BYTES)}\n... [truncated]`
}

function normalizeVirtualPath(rootDir: string, target: string): string {
	return target.startsWith("/") ? path.posix.normalize(target) : path.posix.resolve(rootDir, target)
}

/** Tier 1 isolated virtual filesystem and shell backed by just-bash with zero host access. */
class JustBashVirtualEnvironment implements HarnessToolEnvironment {
	readonly rootDir: string
	private readonly fs: InMemoryFs
	private readonly bash: Bash

	constructor(initialFiles: Record<string, string> = {}, rootDir = DEFAULT_ROOT) {
		this.rootDir = rootDir
		const seeded: Record<string, string> = {}
		for (const [filePath, content] of Object.entries(initialFiles)) {
			seeded[normalizeVirtualPath(rootDir, filePath)] = content
		}

		this.fs = new InMemoryFs(seeded)
		this.bash = new Bash({
			fs: this.fs,
			cwd: rootDir,
			env: {
				HOME: rootDir,
				PATH: "/usr/local/bin:/usr/bin:/bin",
				CANTOS_TIER: "virtual"
			}
		})
	}

	async exec(command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<HarnessToolExecResult> {
		const execCwd = opts?.cwd === undefined ? this.rootDir : normalizeVirtualPath(this.rootDir, opts.cwd)
		const result = await this.bash.exec(command, { cwd: execCwd })
		return {
			stdout: truncateOutput(result.stdout),
			stderr: truncateOutput(result.stderr),
			exitCode: result.exitCode
		}
	}

	readFile(filePath: string): Promise<string> {
		const normalized = normalizeVirtualPath(this.rootDir, filePath)
		return this.fs.readFile(normalized)
	}

	async writeFile(filePath: string, content: string): Promise<void> {
		const normalized = normalizeVirtualPath(this.rootDir, filePath)
		const dir = path.posix.dirname(normalized)
		if (dir !== "/") {
			await this.fs.mkdir(dir, { recursive: true })
		}
		await this.fs.writeFile(normalized, content)
	}

	async listFiles(dir?: string): Promise<string[]> {
		const targetDir = dir === undefined ? this.rootDir : normalizeVirtualPath(this.rootDir, dir)
		const entries = await this.fs.readdir(targetDir)
		return [...entries].toSorted()
	}
}

export { JustBashVirtualEnvironment }
