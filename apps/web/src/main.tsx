import "./styles/app.css"

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { App } from "./app"

const rootElement = document.querySelector("#root")
if (!rootElement) {
	throw new Error("Missing #root element")
}

createRoot(rootElement).render(
	<StrictMode>
		<App />
	</StrictMode>
)
