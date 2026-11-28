import "@testing-library/jest-dom/vitest"
import { cleanup } from "@testing-library/react"
import { afterEach } from "vitest"

// Loaded only by the jsdom projects (see vitest.workspace.ts).
afterEach(() => {
	cleanup()
})
