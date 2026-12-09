---
name: cassette
description: Reproduce a flaky or broken AI agent run, freeze its LLM and MCP responses into a .cassette.json, iterate with offline replay, and commit a Vitest regression test. Use when a coding agent failed on a step, a tool call drifted, a run is flaky, or the user asks for a cassette, replay, hybrid replay, or an agent regression test.
license: MIT
compatibility: Node 20. Strict replay needs no LLM API key. Published CLI is `npx agent-cassette`. Published MCP server is `npx -y agent-cassette-mcp-server`. In this repo, `pnpm build` then `node packages/cli/dist/bin.js`.
---

# Cassette regression

Freeze one broken or flaky agent run, then fix it against the recording. Strict replay stays offline. Do not re-record to make a red replay pass unless the user asked to update the fixture.

Use the MCP tools when the `cassette` server is connected: `list_cassettes`, `inspect_cassette`, `diff_cassettes`, `run_cassette`, `scaffold_regression_test`. Otherwise use `npx agent-cassette`. In this checkout, after `pnpm build`, that binary is `node packages/cli/dist/bin.js`.

## Steps

1. Find the run. `list_cassettes` on the project. If one matches the bug, `inspect_cassette` and read `sessions`, `trajectory.steps`, and `trajectory.finalState`. Note the step the user named.

2. Record if nothing matches. `run_cassette` with `mode: "record"`, `command` as an argv array (no shell), and `cassette` set to a new `name.cassette.json`. For streamable HTTP MCP pass `mcpUpstream`. For stdio pass `mcpTransport: "stdio"` and `mcpCommand`. For several servers pass `mcpConfig` pointing at an `mcp.json` (`mcpServers` of `command` or `url`). Cassette rewrites it and sets `CASSETTE_MCP_CONFIG`. Point `openaiUpstream` and `anthropicUpstream` at local fakes when no model key is available. Strict replay does not need a key. Hybrid does.

3. Read the cassette before you trust it. Default redaction covers common API keys and auth headers. Prompts and tool arguments are stored on purpose. If a secret is still in the file, do not commit it.

4. Scaffold the test. `scaffold_regression_test` with the cassette path. The generated test is the whole integration:

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

test("regression: read-notes", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

`runAgent` must return `{ answer }`. If the real function returns a different shape, change that one assertion. The expected text is the cassette's final state. When `placement` says zero-config, put the test next to `cassettes/<name>.cassette.json` and do not pass `dir`.

5. Replay until it passes. `run_cassette` with `mode: "replay"` (strict, offline). `status: "pass"` means the requests matched. `status: "diverged"` means a request or tool argument changed. The `summary` names the step. Fix the agent. Replay again. Keep the cassette. To see a failure path, pass `fault`, for example `["tool:write_file=error:EACCES"]` or `["llm=ratelimit"]`. The summary lists the faults. Strict replay does not fail only because the agent then recovers. Assert on that behavior, or use hybrid so a live model can choose the recovery. A fault does not rewrite the cassette.

6. Use hybrid only to ask whether a live model still picks the same tools. `mode: "hybrid"` serves MCP from the cassette and calls the LLM upstream. It returns `diverged` when the tool trajectory or the final state differs. The default comparison is exact. For a prompt or model change, add `--match tools` (names only), `--ignore-args tool.path` (drop specific fields), or `--unordered-reads` with `--read-only tool` (consecutive reads are a set). `withCassette` takes the same options: `match`, `ignoreArgs`, `unorderedReads`, and `readOnly`. Skip hybrid when no model key is available.

7. Diff when you need a before and after. `diff_cassettes` on the two files. `same: false` means a tool step or the final state changed. Update the committed cassette only when the user wants that new behavior frozen.

8. Commit the cassette and the test together. The test must pass with no network. Say what was recorded, that strict replay passed, and whether hybrid was run.

## CLI equivalents

```bash
npx agent-cassette inspect run.cassette.json
npx agent-cassette record --openai-upstream http://127.0.0.1:4010 --mcp-upstream http://127.0.0.1:4011 -- node agent.js
npx agent-cassette replay -- node agent.js
npx agent-cassette replay --hybrid --match tools --ignore-args read_file.path --unordered-reads --read-only read_file -- node agent.js
npx agent-cassette replay --mcp-config mcp.json --fault tool:write_file=error:EACCES -- node agent.js
npx agent-cassette diff before.cassette.json after.cassette.json
```

`cassette` is the same binary after `npm install --save-dev agent-cassette`. Stdio MCP while recording: `--mcp-transport stdio --mcp-command <server>`. The child attaches with `npx agent-cassette mcp-bridge`. Several servers: `--mcp-config mcp.json`. The rewritten file runs the cassette stdio bridge with `--server <name>`. `npx agent-cassette mcp-bridge --server <name>` is the same bridge.

## Modes

| Situation | Mode |
| --- | --- |
| No cassette yet | `record` |
| Bug must stay frozen, no network | `replay` (strict) |
| Does the live model still choose the same tools? | `hybrid` |
| Did two runs take different tools or end differently? | `diff_cassettes` |
