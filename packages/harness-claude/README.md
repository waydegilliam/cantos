# `@cantos/harness-claude`

Emulated **Claude Code** TypeScript harness adapter implementing `@cantos/core`'s `HarnessAdapter` contract over
`HarnessToolEnvironment`.

- **Pinned upstream CLI:** `@anthropic-ai/claude-code@2.1.346` (`prompts/upstream.json`,
  `prompts/claude-code-system.json`, `prompts/bash-first.json`, `prompts/bash-platform.json`, `tools/upstream.json`,
  `upstream/requests.json`)
- **Models:** `claude-opus-5-5` (default), `claude-fable-5-2`, `claude-sonnet-5-5`, `claude-haiku-5-5`
- **Unified contract:** Consumes and emits Cantos Responses-API `ConversationItem[]` and `ResponseStreamEvent`s
  (including cross-provider history from Codex).

## Wire Protocol & Auth

| Mode                   | Endpoint                                               | Auth & Wire Details                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **API key**            | `POST <baseUrl>/v1/messages?beta=true`                 | `x-api-key`, `anthropic-version: 2023-06-01`, `anthropic-beta` (Claude Code 2.1.346 beta flags), `user-agent: claude-cli/2.1.346 (external, sdk-cli)`, `x-app: cli`, `x-claude-code-session-id`, `max_tokens: 128000`, `context_management`, `output_config.effort`, adaptive `thinking`.                                                                    |
| **Subscription OAuth** | `POST https://api.anthropic.com/v1/messages?beta=true` | PKCE manual-code OAuth (`startClaudeSubscriptionLogin` / `completeClaudeSubscriptionLogin`) + auto-refresh; `oauth-2025-04-20` beta flag; `encodeSubscriptionWireBody` (canonical JSON key ordering, `x-anthropic-billing-header` + `xxh64` `cch` checksum, `CLAUDE_IDENTITY` block, `metadata.user_id`); `padForGzip` + gzip compression (`>= 4096` bytes). |

## Parity & Coverage Matrix vs. Claude Code `2.1.346`

### Native Tools

| Tool                                                                                        | Status          | Notes                                                                                                                                                    |
| ------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Bash`                                                                                      | **Implemented** | Runs via `HarnessToolEnvironment.exec` + `BackgroundTaskRegistry` (`runWithYield`), persistent cwd + workspace-escape reset, 30k-char middle truncation. |
| `Read`                                                                                      | **Implemented** | Line-numbered file reads (`offset`/`limit`) via `HarnessToolEnvironment.readFile`, session file-state tracking, empty/EOF reminders.                     |
| `Write`                                                                                     | **Implemented** | Creates/overwrites files via `HarnessToolEnvironment.writeFile` with create-vs-update wording and file-state tracking.                                   |
| `Edit`                                                                                      | **Implemented** | Exact match / `replace_all` replacement, `replace_all: false` input normalization, file-state suffix, `<tool_use_error>` diagnostics.                    |
| `Glob`, `Grep`                                                                              | **Omitted**     | Models search via `Bash` (matching Claude Code's bash-first bypass profile).                                                                             |
| `WebFetch`, `WebSearch`                                                                     | **Omitted**     | Captured in `tools/upstream.json`; not wired (Tier 1 `HarnessToolEnvironment` has no network).                                                           |
| `Agent` (subagents)                                                                         | **Omitted**     | Replaced by Cantos first-class child threads in the V1 architecture.                                                                                     |
| `EnterPlanMode`, `ExitPlanMode`, `Task*`, `TodoWrite`, `Monitor`, `ScheduleWakeup`, `Skill` | **Omitted**     | Captured in `tools/upstream.json` where applicable; not wired into the adapter.                                                                          |

### Host & Loop Features

| Feature                                          | Status              | Notes                                                                                                                                           |
| ------------------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned system prompt & tool schemas              | **Implemented**     | SHA-256 verified against `prompts/upstream.json` (including `prompts/bash-first.json`) in `tests/claude.test.ts`.                               |
| Mid-conversation `# Environment` & `# gitStatus` | **Implemented**     | Emits `role: "system"` `# Environment` + `# Environment update` on cwd change, turn-1 `# gitStatus` when inside a git repo, and 5-round nudges. |
| Prompt caching                                   | **Implemented**     | Static system blocks retain `cache_control: ephemeral`; trailing message carries a dynamic `cache_control: ephemeral` breakpoint each round.    |
| Multi-round tool loop                            | **Implemented**     | Up to `MAX_TOOL_ROUNDS = 48`, abortable via `AbortSignal`.                                                                                      |
| Cross-provider history replay                    | **Implemented**     | `historyToClaudeMessages` translates Codex/unified items; preserves Claude `thinking.signature`.                                                |
| Compaction                                       | **Not implemented** | Auto-compaction is not wired yet.                                                                                                               |
| Live token streaming                             | **Implemented**     | Streams `output_text.delta` and `reasoning_summary_text.delta` live via `AsyncGenerator` as SSE chunks arrive.                                  |
| Permissions / HITL approvals                     | **Not implemented** | Tools execute immediately inside `HarnessToolEnvironment` (bypass-permissions profile).                                                         |
| MCP client                                       | **Not implemented** | Planned via minimal loopback `cantos-mcp` in Phase 2.                                                                                           |
| Local `~/.claude` memory & `CLAUDE.md` discovery | **Not implemented** | Not wired yet.                                                                                                                                  |

## Upstream Request Parity

Every wire-level divergence from real `claude` `2.1.346` is tracked in
[`upstream/differences.json`](upstream/differences.json) (value-pinned with `{ reason, upstream, emulated }`) and
enforced bidirectionally in [`tests/request-parity.test.ts`](tests/request-parity.test.ts):

- Any **undocumented**, **changed**, or **stale** header, parameter, system-block, tool-schema, cache-marker, or message
  difference fails `pnpm test` (which CI runs offline on every PR and push via `mise run test:vitest`).
- Live CLI capture and verification commands run **locally** when bumping `claude` in [`mise.toml`](mise.toml) or
  refreshing fixtures and vendored artifacts.

```bash
# Offline request parity tests (runs in CI via `pnpm test`; zero network, no CLI or credentials needed)
mise run //packages/harness-claude:upstream:request-parity

# Local live end-to-end parity & artifact check against the Mise-pinned `claude` binary (localhost stub + dummy key)
mise run //packages/harness-claude:upstream:request-parity:live
mise run //packages/harness-claude:upstream:verify

# Local capture & refresh after bumping `claude` in packages/harness-claude/mise.toml
mise run //packages/harness-claude:upstream:capture
mise run //packages/harness-claude:upstream:refresh-artifacts
```
