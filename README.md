# Cassette

Cassette records an AI agent run — LLM HTTP calls and MCP tool calls — into one `.cassette.json` file and replays it offline.

## Quick start

Node 20 or newer.

```bash
npm install --save-dev agent-cassette agent-cassette-vitest
```

Record a live run, then replay it without calling the model or the MCP server. The child receives `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` pointed at a local proxy, and `CASSETTE_MCP_URL` pointed at the MCP proxy. `cassette` and `agent-cassette` are the same command.

```bash
npx agent-cassette record --mcp-upstream http://127.0.0.1:4011 -- node agent.js
npx agent-cassette replay -- node agent.js
```

Recording needs the model API key and, for Streamable HTTP, the upstream MCP URL. Replay is strict: a request or tool argument that does not match the recording exits 1 with `CASSETTE DIVERGED`. The file defaults to `<cwd>/<script>.cassette.json`.

A Vitest test records when `cassettes/<name>.cassette.json` is missing and replays it otherwise. Strict replay needs no API key.

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

The example in this repo is [`examples/notes-agent`](examples/notes-agent/README.md). `pnpm demo` prints the recorded upstream time next to an offline replay. `npx agent-cassette --help` lists every flag, including `--hybrid`, `--mcp-transport stdio`, and `--llm-preload`.

## Benchmarks

Five real TypeScript agents were recorded against official MCP reference servers and `claude-haiku-4-5`, then strict-replayed with the model and the MCP server not contacted. Strict replay was exact on all five: same answer, exit 0.

Whole-process replay was 2.0× to 4.0× faster than the live run (0.9s–1.8s versus 2.7s–3.9s). That clock includes starting Node. The Vitest adapter does not start a child process and finishes in tens of milliseconds.

The five recordings cost $0.015893. The workflow that recorded them and also ran hybrid replay cost $0.030678, about three cents. Strict replay spends $0. On that run hybrid matched four of five; a later run matched the fifth as well. Hybrid calls the model again, so it is not the offline regression. The table, cassettes, and reproduce steps are in [docs/benchmarks.md](docs/benchmarks.md). The numbers are from [benchmark run 48164137881](https://github.com/AnmolSahai/cassette/actions/runs/48164137881).

## How it works

A cassette is plain JSON with stable key order. A one-line change in a tool argument is a one-line Git diff.

`agent-cassette-core` is the format, the hash chain, and redaction. It does not open a socket. `agent-cassette-llm-proxy` records OpenAI and Anthropic HTTP, including server-sent events. `agent-cassette-mcp-proxy` records STDIO and Streamable HTTP JSON-RPC. The CLI runs a child process against both proxies. The Vitest adapter opens the same session inside the test. LLM and MCP frames share one writer, so they stay in commit order in a single file.

| Mode | What it does |
| --- | --- |
| `record` | Run the agent against the real network. Redact secrets, then append each exchange. |
| `replay-strict` | 100% offline. Serve recorded responses in order. Fail if a request or tool argument diverges. |
| `replay-hybrid` | Serve MCP from the cassette. Let LLM calls go live, then compare the tool trajectory and the final state. |

Strict is the default. Hybrid can split the two kinds of traffic because each MCP session and each model provider has its own hash chain. JSON-RPC ids are not part of the match. Auth headers are redacted before the file is written. Loopback LLM URLs are stored as the public provider origin (`https://api.openai.com` or `https://api.anthropic.com`), so a later replay still matches after the listen port changes. MCP calls match on the cassette session id (`mcp-1` by default), not the live `Mcp-Session-Id`.

An agent that calls `https://api.openai.com` with no base-URL setting can use `npx agent-cassette record --llm-preload` instead of the HTTP proxy. Use one of those, not both. The format is version 1. Details are in [docs/cassette-format.md](docs/cassette-format.md).

## AI coding agents

`agent-cassette-mcp-server` gives a coding agent five tools: list cassettes, inspect a run, diff two files, record or replay a command, and scaffold a Vitest regression. After the package is on npm:

```bash
npx -y agent-cassette-mcp-server
```

```json
{
  "mcpServers": {
    "cassette": {
      "command": "npx",
      "args": ["-y", "agent-cassette-mcp-server"]
    }
  }
}
```

[skills/cassette/SKILL.md](skills/cassette/SKILL.md) is the workflow: find or record the broken run, freeze it, scaffold a test, replay offline until it passes, commit the cassette and the test. The same text is at [SKILL.md](SKILL.md). [docs/agents.md](docs/agents.md) maps `llms.txt`, `evaluate.md`, and the Claude Code, Cursor, and Windsurf configs. In this checkout, before the first publish, those configs start `node packages/mcp-server/dist/bin.js`.

## Packages

| Package | What it is |
| --- | --- |
| `agent-cassette` | The `cassette` and `agent-cassette` binaries: record, replay, diff, inspect. |
| `agent-cassette-core` | Schema, read/write, canonical hashing, strict and hash matching, redaction. |
| `agent-cassette-mcp-proxy` | STDIO and Streamable HTTP proxy. Parsed JSON-RPC only. |
| `agent-cassette-llm-proxy` | OpenAI and Anthropic HTTP proxy, including SSE assembly. |
| `agent-cassette-vitest` | `withCassette`. Records when the file is missing. |
| `agent-cassette-mcp-server` | MCP server for coding agents. |

Change the format in `agent-cassette-core` and bump `CASSETTE_VERSION`. The other packages should call `recordInteraction`, `assertMatch`, and `assertIntegrity` instead of inventing a second schema.

## Development

This repository uses pnpm 10. The root package and `benchmarks` stay private.

```bash
pnpm install
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

Publishing is the manual [Release](.github/workflows/release.yml) workflow. It defaults to a dry run.

## Secrets

Default redaction removes common API keys, auth headers, and secret-shaped body fields before the file is written. It is not a DLP system. Tool arguments, prompts, and model outputs are stored as the agent sent them. Read a cassette before committing it, and pass a custom `RedactionRule` when a secret does not match the defaults.

## License

MIT. See [LICENSE](LICENSE).
