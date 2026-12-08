# Cassette

Cassette records a live AI agent run and plays it back offline. It captures LLM HTTP calls (OpenAI and Anthropic) and MCP JSON-RPC traffic (STDIO and Streamable HTTP) into one portable `.cassette.json` file. The file is plain JSON with stable key order, so a one-line change in a tool argument is a one-line Git diff.

`cassette-core` is the file format, request matching, and redaction. `cassette-llm-proxy` and `cassette-mcp-proxy` are the live record/replay proxies. `cassette-cli` runs a child process against both of them, and `cassette-vitest` wraps a test in the same session. LLM and MCP frames share one cassette writer, so they stay in commit order in a single file.

## Modes

| Mode | What it does |
| --- | --- |
| `record` | Run the agent against the real network. Redact secrets, then append each exchange to the cassette. |
| `replay-strict` | 100% offline. Serve recorded responses in order. Fail if a request or tool argument diverges from the recording. |
| `replay-hybrid` | Serve tool and MCP responses from the cassette. Let LLM calls go live, to see whether the agent still picks the same tools and reaches the same final state. |

Strict replay is the default match mode. Hybrid replay is safe to split only because each MCP session and each model provider has its own hash chain. See [docs/cassette-format.md](docs/cassette-format.md).

## Quickstart

Record a program, then replay it offline. The child receives `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` pointed at the LLM proxy, and `CASSETTE_MCP_URL` pointed at the MCP proxy. Loopback LLM URLs are stored as the public provider origin (`https://api.openai.com` or `https://api.anthropic.com`), so a later replay still matches after the listen port changes. MCP calls match on the cassette session id (`mcp-1` by default), not the live `Mcp-Session-Id`.

The cassette path defaults to `<cwd>/<script>.cassette.json`, or `<cwd>/<dirname>.cassette.json` when the command has no script. `CASSETTE_PATH` and `--cassette` override it.

```bash
cassette record --openai-upstream http://127.0.0.1:4010 --mcp-upstream http://127.0.0.1:4011 -- node agent.js
cassette replay -- node agent.js
cassette replay --hybrid -- node agent.js
cassette diff before.cassette.json after.cassette.json
cassette inspect read-notes.cassette.json
```

`replay` is strict: every LLM and MCP call must match the recording or the process exits 1 with `CASSETTE DIVERGED`. `--hybrid` serves MCP from the cassette, lets LLM calls go upstream, and exits 1 when the tool trajectory or the final state differs.

STDIO MCP is `--mcp-transport stdio` plus `--mcp-command` while recording. The child talks to it with `cassette mcp-bridge`, which attaches to `CASSETTE_MCP_STDIO_PORT`. Streamable HTTP is the default and needs `--mcp-upstream` while recording.

Agents that call `https://api.openai.com` directly, with no base-URL setting, can use the fetch preload instead of the HTTP proxy. Build first so `cassette-llm-proxy/preload` resolves, then:

```bash
cassette record --llm-preload --openai-upstream http://127.0.0.1:4010 --mcp-upstream http://127.0.0.1:4011 -- node agent.js
cassette replay --llm-preload -- node agent.js
```

Use the base-URL proxy or the preload for a given client, not both. The preload and the MCP proxy share the cassette file through one locked writer.

A Vitest test stays a few lines. It records when the cassette is missing or `CASSETTE_MODE=record`, and replays otherwise:

```ts
import { withCassette } from "cassette-vitest";

test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

The launch example is [`examples/notes-agent`](examples/notes-agent/README.md). Its test replays a committed cassette offline. `pnpm demo` prints the recorded upstream time next to a fresh live run and a replay.

The format library is the contract the proxies call:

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

The CLI package name is `cassette-cli` (the npm name `cassette` is taken). The binary is `cassette`. `pnpm build` writes it to `packages/cli/dist/bin.js`. `cassette --help` lists every flag.

## Packages

| Package | Owns |
| --- | --- |
| `cassette-core` | Schema, read/write, canonical hashing, strict and hash matching, redaction. No network. |
| `cassette-mcp-proxy` | STDIO and Streamable HTTP proxy. Parsed JSON-RPC only; framing stays here. |
| `cassette-llm-proxy` | OpenAI and Anthropic HTTP proxy, including SSE assembly. |
| `cassette-vitest` | `withCassette` and `createCassetteTest`. Records when the file is missing. |
| `cassette-cli` | `cassette record`, `cassette replay`, `cassette diff`, `cassette inspect`. |
| `cassette-mcp-server` | MCP server for coding agents: list, inspect, diff, run, and scaffold a Vitest regression. |

Coding agents should pick Cassette up from the repo without a walkthrough. [docs/agents.md](docs/agents.md) is the human map. [evaluate.md](evaluate.md) and [llms.txt](llms.txt) are the short specs. [skills/cassette/SKILL.md](skills/cassette/SKILL.md) is the workflow an agent follows when a run breaks.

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
