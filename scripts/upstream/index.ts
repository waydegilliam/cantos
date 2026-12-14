export {
	captureFetchRequest,
	listenLocal,
	readCliVersion,
	readMiseToolVersion,
	recordCapturedRequest,
	runCaptureScript,
	runCli,
	runWithCaptureDirs,
	type UpstreamRequestFixture,
	writeSseResponse
} from "./capture.ts"
export { assertRequestParity, diffCapturedRequests, type RequestParityDiff } from "./diff.ts"
export {
	assertFactParity,
	diffParityFacts,
	type DocumentedFactDifference,
	extractRequestFacts,
	type FactParityDiff
} from "./facts.ts"
export {
	type CapturedHttpRequest,
	DARWIN_BASH_CONTAINERS_BULLET,
	DARWIN_BASH_HEREDOC_PARAGRAPH,
	decodeJsonRequestBody,
	isPlainRecord,
	normalizeCapturedRequest,
	type NormalizeRequestOptions,
	stripDarwinBashNotices
} from "./normalize.ts"
