import viteReact from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { defineConfig, defineProject, type TestProjectConfiguration } from "vitest/config"

interface PackageProjectOptions {
	name: string
	root: string
	env?: Record<string, string>
}

function definePackageProject({ name, root, env = {} }: PackageProjectOptions): TestProjectConfiguration {
	return defineProject({
		plugins: [viteReact()],
		resolve: { tsconfigPaths: true },
		test: {
			name,
			root,
			env: { TZ: "UTC", ...env },
			environment: "node",
			include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx}"]
		}
	})
}

const projects: TestProjectConfiguration[] = [
	definePackageProject({
		name: "core",
		root: "packages/core"
	}),
	definePackageProject({
		name: "harness-runtime",
		root: "packages/harness-runtime"
	}),
	definePackageProject({
		name: "harness-claude",
		root: "packages/harness-claude"
	}),
	definePackageProject({
		name: "harness-codex",
		root: "packages/harness-codex"
	}),
	definePackageProject({
		name: "server",
		root: "services/server"
	}),
	definePackageProject({
		name: "web",
		root: "apps/web"
	}),
	defineProject({
		resolve: { tsconfigPaths: true },
		test: {
			name: "scripts",
			root: "scripts",
			env: { TZ: "UTC" },
			environment: "node",
			include: ["**/*.test.ts"]
		}
	})
]

export default defineConfig({
	root: fileURLToPath(new URL("../..", import.meta.url)),
	test: {
		env: { TZ: "UTC" },
		passWithNoTests: true,
		...(projects.length > 0 ? { projects } : {})
	}
})
