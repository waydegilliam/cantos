# `@cantos/harness-runtime`

Shared runtime primitives for Cantos's emulated TypeScript harnesses (`@cantos/harness-claude`,
`@cantos/harness-codex`):

- HTTP retry and `gzip`/`zstd` request compression (`fetchWithRetry`, `compressGzip`, `compressZstd`)
- Server-Sent Events parsing (`parseSseStream`)
- OAuth PKCE generation, loopback callback handling, and hardened token exchange (`generatePkce`,
  `startLoopbackCallbackServer`, `postOauthToken`)
- Background shell task tracking (`BackgroundTaskRegistry`)
- Shared Responses-API stream and JSON helpers (`addResponseUsage`, `emitToolCallExecution`, `formatResponseErrorEvent`,
  `isPlainRecord`, `parseJsonRecord`)

Upstream CLI capture and request parity scripts live outside this package in
[`scripts/upstream/`](../../scripts/upstream/README.md).
