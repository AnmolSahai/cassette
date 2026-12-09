# Contributing

Cassette is an MIT-licensed developer tool. Phase 1 is the `.cassette.json` format in `agent-cassette-core`. Pull requests that record traffic, replay it, or hook Vitest belong in the package that owns that work.

## Setup

Node 20 or newer and pnpm 10.

```bash
pnpm install
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

CI runs those four commands. `pnpm test` does not require a prior build.

## Package boundaries

- `packages/core` — format, types, matching, redaction, file IO. This is the contract the other packages share.
- `packages/mcp-proxy` — STDIO and Streamable HTTP.
- `packages/llm-proxy` — OpenAI and Anthropic HTTP.
- `packages/vitest` — the Vitest adapter.
- `packages/cli` — the `cassette` binary and the `agent-cassette` alias. The npm package name is `agent-cassette`.
- `packages/mcp-server` — the MCP server coding agents call. The npm package name is `agent-cassette-mcp-server` (`npx -y agent-cassette-mcp-server`).

Publishable packages are version 0.1.0. The root package and `benchmarks` stay private. Publish with the Release workflow, which defaults to a dry run. Do not publish from a laptop.

Keep a change inside one package unless the format itself has to grow. Proxies should pass raw requests into core. Core normalizes, redacts, and hashes. Pre-parsing provider-specific JSON strings, or stripping headers before `recordInteraction`, changes the match hash.

## Format changes

`CASSETTE_VERSION` is `1.1`. Readers still accept version `1`. The schema rejects unknown fields and unknown versions.

- Adding a required field, changing match material, or changing the meaning of an existing field requires a version bump, a schema update, a note in `docs/cassette-format.md`, and tests.
- The example cassette in that doc is compared byte-for-byte with `serializeCassette` in `packages/core/src/format.test.ts`. Update the example when serialization changes.
- Prefer optional fields only when old files must still parse. Old readers are strict, so a new field still needs a core release before proxies write it.

## Tests

Vitest. Put tests next to the code in `src/*.test.ts`. Format tests should go through the public exports of `agent-cassette-core`, not private helpers, except for the shared fixtures in `test-helpers.ts`.

Match tests should cover a divergence, not only a hit. Redaction tests should show that the secret string is absent from `serializeCassette` output.

## Pull requests

Describe the behavior change and how you tested it. A format change should name the version and the match-material impact so replay stays deterministic.
