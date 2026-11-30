# `@cantos/core`

Shared Zod schemas, runtime contracts, and pure timeline projections used across `@cantos/server` and `@cantos/web`.
Depends only on `zod` so it stays safe to import in both Node and browser environments.

## Layout

```text
src/
├── schemas/
│   ├── harness.ts    # Harness IDs, execution tiers, run lifecycle states, and usage
│   ├── parts.ts      # Structured request/response content parts and normalized tool kinds
│   ├── thread-items.ts # Canonical persisted ThreadItem union (requests, responses, control entries)
│   └── events.ts     # Live TurnStreamEvent deltas, control signals, and WebSocket frames
├── contracts.ts      # HarnessAdapter, TurnExecutionContext, VirtualToolEnvironment, and LiveEventBus interfaces
├── projections.ts    # UI timeline tool pairing (pairTools) and cross-harness handoffs (compileHandoffContext)
└── index.ts          # Public package entrypoint re-exporting all modules
```

All consumers should import from `@cantos/core`; internal cross-module imports use the `#/*` subpath alias.
