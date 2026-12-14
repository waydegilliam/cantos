# Upstream Request Parity Scripts

Standalone Node/TypeScript tooling for capturing real upstream CLI HTTP traffic and verifying wire-level request parity
for Cantos's emulated harnesses (`@cantos/harness-claude`, `@cantos/harness-codex`).

## Request Parity Model

Each emulated harness pins a multi-round upstream HTTP request fixture (`upstream/requests.json`) captured from the real
upstream CLI against a local `127.0.0.1` stub server (dummy API key, zero external network).

During `pnpm test` (100% offline, no CLIs or credentials required), each harness's `tests/request-parity.test.ts`:

1. Runs the emulated adapter on the exact same scripted multi-round tool turn via a capturing `fetchImpl`.
2. Diffs every normalized endpoint path, header, top-level parameter, system/instructions block, tool schema, and
   message/input item against `upstream/requests.json`.
3. Runs `assertRequestParity(diffs, differences)` against `upstream/differences.json`:
    - **Undocumented difference → fails the test** (prevents silent drift).
    - **Stale allowlist entry → fails the test** (forces removing entries once parity is achieved).

Note: `.prettierignore` at the repo root ignores each harness's `prompts/**` and `tools/**` directories so vendored
upstream prompt and tool text keeps its exact formatting and stays byte-for-byte identical.

## Commands

```bash
# Offline request parity tests
mise run //packages/harness-claude:upstream:request-parity
mise run //packages/harness-codex:upstream:request-parity

# Live drift checks against Mise-pinned CLIs (localhost stub + dummy key)
mise run //packages/harness-claude:upstream:request-parity:live
mise run //packages/harness-codex:upstream:request-parity:live

# Refresh upstream/requests.json fixtures locally using each harness's Mise-pinned CLI
mise run //packages/harness-claude:upstream:capture
mise run //packages/harness-codex:upstream:capture
```
