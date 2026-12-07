# `@cantos/harness-runtime`

Shared transport, auth, background-task, and upstream-conformance primitives used by Cantos's emulated TypeScript
harnesses (`@cantos/harness-claude`, `@cantos/harness-codex`).

## Modules

| Module                       | Purpose                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/http.ts`                | `fetchWithRetry` (exponential backoff, `Retry-After` parsing), `HarnessHttpError`, `compressGzip`, `compressZstd`.                                                                                                              |
| `src/sse.ts`                 | Streaming `parseSseStream` async iterator for Server-Sent Events.                                                                                                                                                               |
| `src/oauth.ts`               | PKCE challenge/verifier generation (`generatePkce`) and local loopback OAuth callback server (`startLoopbackCallbackServer`).                                                                                                   |
| `src/background-tasks.ts`    | `BackgroundTaskRegistry` with `runWithYield` so long-running shell commands can yield a task/session ID.                                                                                                                        |
| `src/conformance.ts`         | Request normalization (`normalizeCapturedRequest`), gzip/zstd JSON decoding (`decodeJsonRequestBody`), structural request diffing (`diffCapturedRequests`), and strict bidirectional allowlist assertion (`assertConformance`). |
| `src/conformance-capture.ts` | Provider-agnostic local stub server, CLI runner, SSE reply writer, and `mise.toml` version-pin reader used by per-harness capture scripts and conformance tests.                                                                |

## Upstream Conformance Model

Each emulated harness pins a golden multi-round HTTP request fixture (`upstream/golden-requests.json`) captured from the
real upstream CLI against a local `127.0.0.1` stub server (dummy API key, zero external network).

During `pnpm test` (100% offline, no CLIs or credentials required), each harness's `tests/conformance.test.ts`:

1. Runs the emulated adapter on the exact same scripted multi-round tool turn via a capturing `fetchImpl`.
2. Diffs every normalized endpoint path, header, top-level parameter, system/instructions block, tool schema, and
   message/input item against `upstream/golden-requests.json`.
3. Runs `assertConformance(diffs, differences)` against `upstream/differences.json`:
    - **Undocumented difference → fails the test** (prevents silent drift).
    - **Stale allowlist entry → fails the test** (forces removing entries once parity is achieved).

To refresh golden fixtures locally using each harness's Mise-pinned CLI:

```bash
mise run //packages/harness-claude:capture
mise run //packages/harness-codex:capture
```
