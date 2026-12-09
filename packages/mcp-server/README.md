# agent-cassette-mcp-server

MCP server that exposes Cassette to a coding agent. The agent lists cassettes, inspects a run, diffs two, runs a command in record, replay, or hybrid mode, and scaffolds a Vitest regression from a cassette.

The published command is `npx -y agent-cassette-mcp-server`. `cassette-mcp-server` is the same binary. In this checkout:

```bash
pnpm build
node packages/mcp-server/dist/bin.js
```

The binary speaks stdio JSON-RPC and does not write to stdout except for protocol messages.

## Tools

| Tool | What the agent gets back |
| --- | --- |
| `list_cassettes` | `.cassette.json` files under a directory. Skips `node_modules`, `dist`, `coverage`, and `.git`. |
| `inspect_cassette` | Sessions, tool trajectory, and final state. |
| `diff_cassettes` | Whether two cassettes share a tool trajectory and a final state. |
| `run_cassette` | `pass`, `diverged`, or `failed` for `record`, `replay` (strict), or `hybrid`. |
| `scaffold_regression_test` | A short Vitest file that calls `withCassette`. |

`replay` is offline. `hybrid` serves MCP from the cassette and lets the LLM call go upstream, then compares the tool trajectory and the final state. A divergent run returns `status: "diverged"` and a summary line. It does not rewrite the cassette.

`run_cassette` takes an argv array. It does not use a shell. `mcpArgs` entries cannot start with `-`, matching the CLI. `mcpConfig` is an mcp.json path. `fault` is a list of replay specs such as `tool:write_file=error:EACCES` or `llm=error:529|overloaded`. The command is killed at `timeoutMs` (default 120000, max 600000).

The scaffolded test is the zero-config form when it will sit next to `cassettes/<name>.cassette.json`:

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

test("regression: read-notes", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

`runAgent` should return `{ answer }`. If it returns something else, change that one assertion. The expected final text comes from the cassette.

## Tests

`pnpm test` drives the server with the official MCP SDK client (`@modelcontextprotocol/sdk`). It also records that client's stdio session with `cassette record` and replays it with `cassette replay`. The test spawns `src/launch.mjs`, which loads TypeScript source, so the suite does not need `dist/`.

Claude Code, Cursor, and Windsurf snippets live at the repo root. See [docs/agents.md](../../docs/agents.md).
