import { describe, expect, it } from "vitest"

import { JustBashVirtualEnvironment } from "#/runtime/virtual-env.ts"

describe("JustBashVirtualEnvironment", () => {
	it("reads, writes, lists, and executes shell commands inside /vault", async () => {
		const env = new JustBashVirtualEnvironment({
			"/vault/readme.md": "hello cantos\nsecond line\n"
		})

		expect(await env.listFiles()).toEqual(["readme.md"])
		expect(await env.readFile("/vault/readme.md")).toContain("hello cantos")

		await env.writeFile("notes/plan.md", "step 1\nstep 2\n")
		const res = await env.exec("grep -n 'step 2' notes/plan.md")
		expect(res.exitCode).toBe(0)
		expect(res.stdout.trim()).toBe("2:step 2")
	})

	it("isolates virtual execution from host environment variables and host files", async () => {
		const env = new JustBashVirtualEnvironment()
		const envResult = await env.exec("echo $DATABASE_URL $ANTHROPIC_API_KEY $CANTOS_TIER")
		expect(envResult.exitCode).toBe(0)
		expect(envResult.stdout.trim()).toBe("virtual")

		const hostFileResult = await env.exec("cat /etc/hosts")
		expect(hostFileResult.exitCode).not.toBe(0)
	})
})
