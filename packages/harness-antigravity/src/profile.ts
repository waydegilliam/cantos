import type { ThinkingLevel } from "@cantos/core"

const SKIP_SIGNATURE = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I="

type AntigravityThinkingConfig =
	| { kind: "level"; level: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" }
	| { kind: "budget"; budget: number }

/** Model profile matching agy 1.5.13 generation config and compaction thresholds. */
interface AntigravityProfile {
	model: string
	display: string
	modelEnum: string
	gemini: boolean
	maxOutputTokens: number
	thinking: AntigravityThinkingConfig
	compactionLimit: number
	compactionOutputTokens: number
	maxUserRequests: number
	claudeReadFile: boolean
	skipSignature: boolean
}

function titleCaseModel(model: string): string {
	return model
		.split("-")
		.map((word) => (word.length > 0 ? `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}` : ""))
		.join(" ")
}

function displayLevelLabel(level: "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH"): string {
	if (level === "LOW" || level === "MINIMAL") {
		return "Low"
	}
	if (level === "MEDIUM") {
		return "Medium"
	}
	if (level === "XHIGH") {
		return "Extra High"
	}
	return "High"
}

function mapThinkingLevel(level: ThinkingLevel | undefined): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" {
	if (level === "none") {
		return "MINIMAL"
	}
	if (level === "low") {
		return "LOW"
	}
	if (level === "medium") {
		return "MEDIUM"
	}
	if (level === "xhigh" || level === "max") {
		return "XHIGH"
	}
	return "HIGH"
}

/** Resolves the Antigravity model profile for a model ID and optional thinking level. */
function profileForModel(model: string, thinkingLevel?: ThinkingLevel): AntigravityProfile {
	const lower = model.toLowerCase()
	const mappedLevel = mapThinkingLevel(thinkingLevel)

	if (lower.startsWith("claude")) {
		return {
			model,
			display: titleCaseModel(model),
			modelEnum: "MODEL_PLACEHOLDER_M359",
			gemini: false,
			maxOutputTokens: 8192,
			thinking: { kind: "budget", budget: 4096 },
			compactionLimit: 256_000,
			compactionOutputTokens: 32_768,
			maxUserRequests: 10,
			claudeReadFile: true,
			skipSignature: false
		}
	}

	const isGemini4Neon = lower.startsWith("gemini-4-neon")
	const isLegacyGemini = lower.startsWith("gemini-3") || lower.startsWith("gemini-2")
	const levelLabel = displayLevelLabel(mappedLevel)

	return {
		model,
		display: isGemini4Neon ? `Gemini 4 Neon (${levelLabel})` : titleCaseModel(model),
		modelEnum: "MODEL_PLACEHOLDER_M467",
		gemini: true,
		maxOutputTokens: 65_536,
		thinking: { kind: "level", level: mappedLevel },
		compactionLimit: isLegacyGemini ? 256_000 : 512_000,
		compactionOutputTokens: 32_768,
		maxUserRequests: 10,
		claudeReadFile: false,
		skipSignature: true
	}
}

/** Builds the Gemini generationConfig object for a profile. */
function buildGenerationConfig(
	profile: AntigravityProfile,
	maxOutputTokens = profile.maxOutputTokens
): Record<string, unknown> {
	const thinkingConfig =
		profile.thinking.kind === "level"
			? { includeThoughts: true, thinkingLevel: profile.thinking.level }
			: { includeThoughts: true, thinkingBudget: profile.thinking.budget }
	return {
		maxOutputTokens,
		thinkingConfig
	}
}

export { buildGenerationConfig, profileForModel, SKIP_SIGNATURE }
export type { AntigravityProfile, AntigravityThinkingConfig }
