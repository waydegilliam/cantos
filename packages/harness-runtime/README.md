# `@cantos/harness-runtime`

Shared HTTP retry/compression, SSE streaming, OAuth PKCE/loopback, background-task, and upstream-conformance primitives
used by Cantos's emulated TypeScript harnesses (`@cantos/harness-claude`, `@cantos/harness-codex`).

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

Note: `.prettierignore` at the repo root ignores each harness's `prompts/**` and `tools/**` directories so vendored
upstream prompt and tool text keeps its exact formatting and stays byte-for-byte conformant.

To refresh golden fixtures locally using each harness's Mise-pinned CLI:

```bash
mise run //packages/harness-claude:capture
mise run //packages/harness-codex:capture
```
