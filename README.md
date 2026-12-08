# Cassette

Cassette records a live AI agent run and plays it back offline. It captures LLM HTTP calls (OpenAI and Anthropic) and MCP JSON-RPC traffic (STDIO and Streamable HTTP) into one portable `.cassette.json` file. The file is plain JSON with stable key order, so a one-line change in a tool argument is a one-line Git diff.

This repository is Phase 1: the file format, request matching, and redaction live in `cassette-core`. The CLI, proxies, and Vitest adapter are package boundaries with stubs, so later work can land in parallel.

## Modes

| Mode | What it does |
| --- | --- |
| `record` | Run the agent against the real network. Redact secrets, then append each exchange to the cassette. |
| `replay-strict` | 100% offline. Serve recorded responses in order. Fail if a request or tool argument diverges from the recording. |
| `replay-hybrid` | Serve tool and MCP responses from the cassette. Let LLM calls go live, to see whether the agent still picks the same tools and reaches the same final state. |

Strict replay is the default match mode. Hybrid replay is safe to split only because each MCP session and each model provider has its own hash chain. See [docs/cassette-format.md](docs/cassette-format.md).

## Phase 1 quickstart

Recording and replay commands are not implemented yet. The format library is:

```ts
import {
  assertMatch,
  createCassette,
  createMatchState,
  recordInteraction,
  writeCassette,
} from "cassette-core";

const cassette = recordInteraction(createCassette("read-file"), {
  kind: "mcp",
  transport: "stdio",
  session: { id: "mcp-1" },
  direction: "client-to-server",
  message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  response: { jsonrpc: "2.0", id: 1, result: { tools: [] } },
  timing: { offsetMs: 0, durationMs: 3 },
});

await writeCassette("read-file.cassette.json", cassette);
assertMatch(cassette, createMatchState(), {
  kind: "mcp",
  transport: "stdio",
  session: { id: "mcp-1" },
  direction: "client-to-server",
  message: { jsonrpc: "2.0", id: 99, method: "tools/list" },
});
```

JSON-RPC ids are not part of the match, so `id: 99` still hits the recorded `tools/list`. Auth headers are redacted before anything is written. Package entry points resolve to `dist/`, so run `pnpm build` before importing `cassette-core` from Node.

The CLI package name is `cassette-cli` (the npm name `cassette` is taken). The binary will be `cassette`:

```bash
cassette record -- node agent.js
cassette replay -- node agent.js
cassette proxy --port 4010
```

Those commands exit with a not-implemented error today. `cassette --help` works.

## Packages

| Package | Owns |
| --- | --- |
| `cassette-core` | Schema, read/write, canonical hashing, strict and hash matching, redaction. No network. |
| `cassette-mcp-proxy` | STDIO and Streamable HTTP proxy. Parsed JSON-RPC only; framing stays here. |
| `cassette-llm-proxy` | OpenAI and Anthropic HTTP proxy, including SSE assembly. |
| `cassette-vitest` | Test hooks for `replay-strict` and `replay-hybrid`. |
| `cassette-cli` | `cassette record`, `cassette replay`, and the local proxy port. Composes the others. |

Change the format in `cassette-core` and bump `CASSETTE_VERSION`. The other packages should call `recordInteraction`, `assertMatch`, and `assertIntegrity` instead of inventing a second schema.

## Development

Requires Node 20+ and pnpm 10.

```bash
pnpm install
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

## Secrets

Default redaction removes common API keys, auth headers, and secret-shaped body fields before the file is written. It is not a DLP system. Tool arguments, prompts, and model outputs are stored as the agent sent them. Read a cassette before committing it, and pass a custom `RedactionRule` when a secret does not match the defaults.

## License

MIT. See [LICENSE](LICENSE).
