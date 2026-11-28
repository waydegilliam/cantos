import viteReact from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig, defineProject, type TestProjectConfiguration } from "vitest/config"

const setupFile = fileURLToPath(new URL("setup-vitest.ts", import.meta.url))

interface PackageProjectsOptions {
	name: string
	root: string
	env?: Record<string, string>
}

function definePackageProjects({ name, root, env = {} }: PackageProjectsOptions): TestProjectConfiguration[] {
	// Route by filename: logic uses DOM-free Node; rendered tests use jsdom with Testing Library.
	return [
		defineProject({
			plugins: [viteReact()],
			resolve: { tsconfigPaths: true },
			test: {
				name: `${name}:unit`,
				root,
				env: { TZ: "UTC", ...env },
				environment: "node",
				include: ["src/**/*.test.{ts,tsx}"],
				exclude: [...configDefaults.exclude, "src/**/*.dom.test.{ts,tsx}"]
			}
		}),
		defineProject({
			plugins: [viteReact()],
			resolve: { tsconfigPaths: true },
			test: {
				name: `${name}:dom`,
				root,
				env: { TZ: "UTC", ...env },
				environment: "jsdom",
				include: ["src/**/*.dom.test.{ts,tsx}"],
				setupFiles: [setupFile]
			}
		})
	]
}

const projects: TestProjectConfiguration[] = []

export { definePackageProjects }
export default defineConfig({
	root: fileURLToPath(new URL("../..", import.meta.url)),
	test: {
		env: { TZ: "UTC" },
		passWithNoTests: true,
		...(projects.length > 0 ? { projects } : {})
	}
})
