# Upstream Request Parity Scripts

Standalone Node/TypeScript tooling for capturing real upstream CLI HTTP traffic and verifying wire-level request parity
for Cantos's emulated harnesses (`@cantos/harness-claude`, `@cantos/harness-codex`).

## Request Parity Model

Each emulated harness pins a multi-round upstream HTTP request fixture (`upstream/requests.json`) captured from the real
upstream CLI against a local `127.0.0.1` stub server (dummy API key, zero external network).

During `pnpm test` (run in CI via `mise run test:vitest`; 100% offline, no CLIs or credentials required), each harness's
`tests/request-parity.test.ts`:

1. Runs the emulated adapter on the exact same scripted multi-round tool turn via a capturing `fetchImpl`.
2. Compares every normalized endpoint path, header, top-level parameter, system/instructions block, tool schema, cache
   marker placement, prefix immutability across rounds, and message/input item against `upstream/requests.json`.
3. Enforces a bidirectional allowlist against `upstream/differences.json` (`assertFactParity` with value-pinned
   `{ reason, upstream, emulated }` entries for Claude; `assertRequestParity` for Codex):
    - **Undocumented difference (`+`) → fails the test** (prevents silent drift).
    - **Changed difference (`~`) → fails the test** (catches upstream or emulated drift even inside allowed keys).
    - **Stale allowlist entry (`-`) → fails the test** (forces removing entries once parity is achieved).

Live CLI capture and verification commands are run **locally** when bumping a pinned CLI version or refreshing committed
fixtures and vendored artifacts; CI executes only the offline parity checks.

Note: `.prettierignore` at the repo root ignores each harness's `prompts/**` and `tools/**` directories so vendored
upstream prompt and tool text keeps its exact formatting and stays byte-for-byte identical.

## Commands

```bash
# Offline request parity tests (runs in CI via `pnpm test`)
mise run //packages/harness-claude:upstream:request-parity
mise run //packages/harness-codex:upstream:request-parity

# Local live drift checks against Mise-pinned CLIs (localhost stub + dummy key)
mise run //packages/harness-claude:upstream:request-parity:live
mise run //packages/harness-codex:upstream:request-parity:live

# Local verification or refresh of Claude vendored system/tool/bash-first artifacts against Mise-pinned claude
mise run //packages/harness-claude:upstream:verify
mise run //packages/harness-claude:upstream:refresh-artifacts

# Local refresh of upstream/requests.json fixtures using each harness's Mise-pinned CLI
mise run //packages/harness-claude:upstream:capture
mise run //packages/harness-codex:upstream:capture
```
