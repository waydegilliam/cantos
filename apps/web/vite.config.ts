import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

export default defineConfig({
	base: "/",
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("src", import.meta.url))
		}
	},
	server: {
		port: 5173,
		strictPort: true,
		proxy: {
			"/api": "http://127.0.0.1:3001",
			"/v1": "http://127.0.0.1:3001"
		}
	},
	build: {
		outDir: "dist",
		emptyOutDir: true
	}
})
