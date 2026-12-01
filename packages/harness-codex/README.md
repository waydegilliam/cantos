# `@cantos/harness-codex`

Emulated **OpenAI Codex CLI** TypeScript harness adapter implementing `@cantos/core`'s `HarnessAdapter` contract over
`HarnessToolEnvironment`.

- **Pinned upstream CLI:** `codex-cli 0.169.0` (`prompts/upstream.json`, `tools/apply_patch.lark`,
  `upstream/golden-requests.json`)
- **Default model:** `gpt-6.2-sol`
- **Unified contract:** Consumes and emits Cantos Responses-API `ConversationItem[]` and `ResponseStreamEvent`s
  (including cross-provider history from Claude).

## Wire Protocol, Auth & Transports

| Mode              | Endpoint                                                                   | Auth & Wire Details                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **API key**       | `POST <baseUrl>/responses` (default `https://api.openai.com/v1/responses`) | `Authorization: Bearer <apiKey>`, `originator: codex_exec`, `version: 0.169.0`, `session-id`, `thread-id`, `x-client-request-id`, `x-codex-turn-state`, `x-codex-exclude`, `x-codex-exclude-stream-fields`; payload includes `tool_choice: "auto"`, `parallel_tool_calls: true`, `prompt_cache_key`, `include: ["reasoning.encrypted_content"]`, `reasoning: { summary: "auto", effort? }`. |
| **ChatGPT OAuth** | `POST https://chatgpt.com/backend-api/codex/responses`                     | PKCE loopback OAuth login (`startChatGptLogin`, ports `1455`/`1457`) + JWT `chatgpt_account_id` extraction + auto-refresh; sends `ChatGPT-Account-ID` header.                                                                                                                                                                                                                               |
| **Transports**    | HTTP SSE (default) or WebSocket (`responses_websockets=2026-02-06`)        | Optional `zstd` request body compression (`compressBody: true`).                                                                                                                                                                                                                                                                                                                            |

## Parity & Coverage Matrix vs. Codex CLI `0.169.0`

### Native Tools

| Tool                                                           | Status                  | Notes                                                                                                                                                         |
| -------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply_patch`                                                  | **Implemented**         | Freeform Lark-grammar custom tool (`tools/apply_patch.lark` + `src/tools/apply-patch.ts`) supporting Add/Update/Delete/Move over `HarnessToolEnvironment`.    |
| `exec_command`                                                 | **Implemented**         | Runs via `HarnessToolEnvironment.exec` + `BackgroundTaskRegistry` (`runWithYield`), returning `{ exit_code, output }` or `{ session_id, status: "running" }`. |
| `write_stdin`                                                  | **Stubbed (read-only)** | Polls buffered output from `BackgroundTaskRegistry.get(session_id)`; does **not** actually write stdin to an interactive PTY.                                 |
| `update_plan`                                                  | **Stubbed (no-op)**     | Returns `"Plan updated"` without persisting or emitting a plan UI artifact.                                                                                   |
| `view_image`                                                   | **Stubbed**             | Returns `"Attached image metadata for <path>"`; does **not** read or attach image bytes.                                                                      |
| `web_search`                                                   | **Omitted**             | Not wired (Tier 1 `HarnessToolEnvironment` has no network).                                                                                                   |
| `multi_agent_v1` (subagents)                                   | **Omitted**             | Replaced by Cantos first-class child threads in the V1 architecture.                                                                                          |
| `get_goal`, `create_goal`, `update_goal`, `request_user_input` | **Omitted**             | Not implemented; HITL questions planned via `DeferredRequests` in Phase 3.                                                                                    |

### Host & Loop Features

| Feature                       | Status              | Notes                                                                                                                                                                          |
| ----------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pinned per-model instructions | **Implemented**     | `sol-6.2.md`, `sol.md`, `astra.md`, `luna.md`, `codex-unknown-model.md`, SHA-256 verified against `prompts/upstream.json` in `tests/codex.test.ts`.                            |
| Multi-round tool loop         | **Implemented**     | Up to `MAX_TOOL_ROUNDS = 48`, abortable via `AbortSignal`; propagates `x-codex-turn-state` across rounds within a single run.                                                  |
| Cross-provider history replay | **Implemented**     | `historyToCodexInput` translates Claude/unified items into Codex `input` items.                                                                                                |
| Prompt caching                | **Implemented**     | Sends `prompt_cache_key: sessionId` on every request.                                                                                                                          |
| Compaction                    | **Not wired**       | `prompts/compact.md` (`loadCodexCompactPrompt`) is bundled, but auto-compaction and `remote_compaction_v2` are not wired yet.                                                  |
| `AGENTS.md` & context delta   | **Partial**         | `captureCodexContext` / `computeCodexContextDelta` exist, but `agentsMd` is a static adapter option (no filesystem walk) and `previous` snapshot isn't persisted across turns. |
| Cross-turn `turnState`        | **In-memory only**  | Propagated between tool rounds of a single `streamResponse` call, not persisted across turns in DB.                                                                            |
| Live token streaming          | **Buffered**        | `adapter.ts` currently buffers per-round deltas in `queuedEvents` and yields after each HTTP round finishes.                                                                   |
| Permissions / HITL approvals  | **Not implemented** | Tools execute immediately inside `HarnessToolEnvironment`.                                                                                                                     |
| MCP client                    | **Not implemented** | Planned via minimal loopback `cantos-mcp` in Phase 2.                                                                                                                          |

## Upstream Conformance Testing

Every wire-level divergence from real `codex-cli 0.169.0` is tracked in
[`upstream/differences.json`](upstream/differences.json) and enforced bidirectionally in
[`tests/conformance.test.ts`](tests/conformance.test.ts):

- Any **undocumented** header, parameter, instructions, tool-schema, or input difference fails `pnpm test`.
- Any **stale** entry in `upstream/differences.json` that no longer differs also fails `pnpm test`.

```bash
# Offline conformance + unit tests (zero network, no CLI or credentials needed)
pnpm exec vitest run --config .config/vitest/vitest.config.ts --project harness-codex

# Live drift check against locally installed `codex` binary (uses localhost stub + dummy key)
CANTOS_LIVE_UPSTREAM=1 pnpm exec vitest run --config .config/vitest/vitest.config.ts --project harness-codex

# Refresh golden-requests.json after bumping the pinned codex CLI version
node packages/harness-runtime/scripts/capture-upstream-requests.ts codex
```
