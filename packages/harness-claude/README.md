# `@cantos/harness-claude`

Emulated **Claude Code** TypeScript harness adapter implementing `@cantos/core`'s `HarnessAdapter` contract over
`VirtualToolEnvironment`.

- **Pinned upstream CLI:** `@anthropic-ai/claude-code@2.1.325` (`prompts/upstream.json`, `tools/upstream.json`,
  `upstream/golden-requests.json`)
- **Default model:** `claude-opus-5-5`
- **Unified contract:** Consumes and emits Cantos Responses-API `ConversationItem[]` and `ResponseStreamEvent`s
  (including cross-provider history from Codex).

## Wire Protocol & Auth

| Mode                   | Endpoint                                               | Auth & Wire Details                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **API key**            | `POST <baseUrl>/v1/messages?beta=true`                 | `x-api-key`, `anthropic-version: 2023-06-01`, `anthropic-beta` (Claude Code 2.1.325 beta flags), `user-agent: claude-cli/2.1.325 (external, sdk-cli)`, `x-app: cli`, `x-claude-code-session-id`, `max_tokens: 128000`, `context_management`, `output_config.effort`, adaptive `thinking`.                                                                    |
| **Subscription OAuth** | `POST https://api.anthropic.com/v1/messages?beta=true` | PKCE manual-code OAuth (`startClaudeSubscriptionLogin` / `completeClaudeSubscriptionLogin`) + auto-refresh; `oauth-2025-04-20` beta flag; `encodeSubscriptionWireBody` (canonical JSON key ordering, `x-anthropic-billing-header` + `xxh64` `cch` checksum, `CLAUDE_IDENTITY` block, `metadata.user_id`); `padForGzip` + gzip compression (`>= 4096` bytes). |

## Parity & Coverage Matrix vs. Claude Code `2.1.325`

### Native Tools

| Tool                                                                                        | Status          | Notes                                                                                                           |
| ------------------------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------- |
| `Bash`                                                                                      | **Implemented** | Runs via `VirtualToolEnvironment.exec` + `BackgroundTaskRegistry` (`runWithYield`), 30k-char middle truncation. |
| `Read`                                                                                      | **Implemented** | Line-numbered file reads (`offset`/`limit`) via `VirtualToolEnvironment.readFile`.                              |
| `Write`                                                                                     | **Implemented** | Creates/overwrites files via `VirtualToolEnvironment.writeFile`.                                                |
| `Edit`                                                                                      | **Implemented** | Exact match / `replace_all` replacement via `VirtualToolEnvironment`.                                           |
| `Glob`, `Grep`                                                                              | **Omitted**     | Captured in `tools/upstream.json`; models currently search via `Bash`.                                          |
| `WebFetch`, `WebSearch`                                                                     | **Omitted**     | Captured in `tools/upstream.json`; not wired (Tier 1 `VirtualToolEnvironment` has no network).                  |
| `Agent` (subagents)                                                                         | **Omitted**     | Replaced by Cantos first-class child threads in the V1 architecture.                                            |
| `EnterPlanMode`, `ExitPlanMode`, `Task*`, `TodoWrite`, `Monitor`, `ScheduleWakeup`, `Skill` | **Omitted**     | Captured in `tools/upstream.json` where applicable; not wired into the adapter.                                 |

### Host & Loop Features

| Feature                                          | Status              | Notes                                                                                                        |
| ------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| Pinned system prompt & tool schemas              | **Implemented**     | SHA-256 verified against `prompts/upstream.json` in `tests/claude.test.ts`.                                  |
| Multi-round tool loop                            | **Implemented**     | Up to `MAX_TOOL_ROUNDS = 48`, abortable via `AbortSignal`.                                                   |
| Cross-provider history replay                    | **Implemented**     | `historyToClaudeMessages` translates Codex/unified items; preserves Claude `thinking.signature`.             |
| Compaction                                       | **Not wired**       | `prompts/compact.md` (`loadCompactPrompt`) is bundled, but auto-compaction is not triggered yet.             |
| Prompt caching                                   | **Partial**         | Static system blocks retain `cache_control: ephemeral`; dynamic message breakpoints are not managed yet.     |
| Live token streaming                             | **Buffered**        | `adapter.ts` currently buffers per-round deltas in `queuedEvents` and yields after each HTTP round finishes. |
| Permissions / HITL approvals                     | **Not implemented** | Tools execute immediately inside `VirtualToolEnvironment`.                                                   |
| MCP client                                       | **Not implemented** | Planned via minimal loopback `cantos-mcp` in Phase 2.                                                        |
| Local `~/.claude` memory & `CLAUDE.md` discovery | **Not implemented** | Only optional static `extraInstructions` is appended to `# Environment`.                                     |

## Upstream Conformance Testing

Every wire-level divergence from real `claude` `2.1.325` is tracked in
[`upstream/differences.json`](upstream/differences.json) and enforced bidirectionally in
[`tests/conformance.test.ts`](tests/conformance.test.ts):

- Any **undocumented** header, parameter, system-block, tool-schema, or message difference fails `pnpm test`.
- Any **stale** entry in `upstream/differences.json` that no longer differs also fails `pnpm test`.

```bash
# Offline conformance + unit tests (zero network, no CLI or credentials needed)
pnpm exec vitest run --config .config/vitest/vitest.config.ts --project harness-claude

# Live drift check against locally installed `claude` binary (uses localhost stub + dummy key)
CANTOS_LIVE_UPSTREAM=1 pnpm exec vitest run --config .config/vitest/vitest.config.ts --project harness-claude

# Refresh golden-requests.json after bumping the pinned claude CLI version
node packages/harness-runtime/scripts/capture-upstream-requests.ts claude
```
