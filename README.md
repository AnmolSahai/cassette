<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg" />
    <img alt="Cassette, drawn as a compact tape labeled Agent Run. It records LLM and MCP calls." src="assets/banner-light.svg" width="720" />
  </picture>
</p>

<h1 align="center">Cassette</h1>

<p align="center">Record your AI agent once. Replay it forever — deterministic, free, offline.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/agent-cassette"><img alt="npm package agent-cassette 0.1.0" src="https://img.shields.io/badge/npm-0.1.0-44403c?logo=npm&amp;logoColor=white" /></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-44403c" /></a>
  <a href="https://github.com/AnmolSahai/cassette/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/AnmolSahai/cassette/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://nodejs.org/"><img alt="Node.js 20 or newer" src="https://img.shields.io/badge/node-%E2%89%A520-44403c?logo=nodedotjs&amp;logoColor=white" /></a>
  <a href="docs/agents.md"><img alt="MCP, stdio and streamable HTTP" src="https://img.shields.io/badge/MCP-stdio%20%2B%20HTTP-44403c" /></a>
</p>

Cassette records an AI agent run — LLM calls to Anthropic or OpenAI, and MCP tool calls — into one redacted `.cassette.json`, then plays that file back without the network.

## A ten-case suite

[`examples/realistic-suite`](examples/realistic-suite/README.md) is a support-ops agent. It loads the filesystem, memory, and everything reference servers from one `mcp.json`. Ten Vitest cases call `claude-haiku-4-5` or `gpt-4o-mini`. `triage-login` is the long one: 12 tool calls, including two reads in a single model response. The other nine are shorter tasks on the same three servers.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/realistic-suite-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/realistic-suite-light.svg" />
    <img alt="Ten cases. Live run 1 was 51483 ms and $0.083478. Strict Vitest replay was 2239 ms and $0." src="assets/realistic-suite-light.svg" width="720" />
  </picture>
</p>

Measured on GitHub Actions in [run 48231222913](https://github.com/AnmolSahai/cassette/actions/runs/48231222913). Dollars are list price from the token counts in the cassettes: Haiku 4.5 at $1 / $5 per million input / output tokens, gpt-4o-mini at $0.15 / $0.60, and $0.075 per million cached input. Strict replay spends $0.

| | Live, run 1 | Strict replay |
| --- | --- | --- |
| Wall clock | 51,483 ms | 2,239 ms in Vitest |
| Cost | $0.083478 | $0 |

The same ten cases were recorded three times. Wall clocks were 51,483 ms, 49,158 ms, and 49,672 ms. Against the first recording, 7 of 20 comparisons had a different tool trajectory (4 cases) and 1 of 20 had a different final answer (`urgent-ticket` once replied `FINAL ticket-1904` instead of `FINAL 1842`). Thirty strict replays differed 0 times. The job also recorded a second `priority-sum` prompt so `cassette diff` had a real divergence. Three recordings plus that extra cassette cost **$0.254268**.

The notes agent further down is the offline path you can run without a key. Its fixtures sleep. This suite does not.

## Why

A test that calls a live model can take a different path each time. It spends money, it waits on the network, and it can change a real system. Cassette records that run once. Strict replay serves the recorded response for each request. Identical requests still come back in the order they were recorded. A different request fails the run.

| | Live run | Cassette replay |
| --- | --- | --- |
| Determinism | The model can pick another tool, or another sentence | Strict replay returns the recorded response for that request |
| Cost | You pay for every token | Strict replay spends $0 |
| Speed | Seconds, plus the model | 2,239 ms for the ten-case suite in Vitest. The notes test was 53 ms. About a second from the CLI, because the process still starts |
| Side effects | Tools hit real systems | Nothing upstream is called |
| Offline and CI | Needs a network and API keys | Runs with the network off, and with no API key |

Strict replay is the default. Hybrid replay is the other mode: tools come from the file, the model is called live, and the run fails if the tool trajectory or the final state changed. Hybrid still costs money.

HTTP recorders such as Polly.js, nock, and vcrpy store an HTTP exchange. They do not keep an MCP session, they do not sit on stdio, and they do not have a hybrid mode, a tool fault that leaves the file alone, or a diff of the tool trajectory. Cassette does those four, in the same `.cassette.json`.

## Who it's for

**AI product engineers** testing an agent against a model and its tools, who want a regression that does not flake, bill, or touch production.

**MCP server and tool authors** who want a client session frozen, then replayed while the server changes.

**AI coding agents** that can install an MCP server, follow a skill, and turn a broken run into a Vitest test. That setup is [below](#for-ai-coding-agents).

## Quick start

Node 20 or newer. `cassette` and `agent-cassette` are the same command.

`agent-cassette` 0.1.0 is not on npm yet, so the install below returns 404 until the [Release](.github/workflows/release.yml) workflow publishes it. The folding checkout under this section runs today.

```bash
npm i -D agent-cassette
npx agent-cassette record --cassette agent.cassette.json -- node agent.js
npx agent-cassette replay --cassette agent.cassette.json -- node agent.js
npx agent-cassette replay --hybrid --cassette agent.cassette.json -- node agent.js
npx agent-cassette diff before.cassette.json after.cassette.json
```

The `--` is required. It splits Cassette's flags from the agent command. Replay is strict unless you pass `--hybrid`. `record` does not take `--strict` or `--hybrid`. The file defaults to `<cwd>/<script>.cassette.json`.

Hybrid comparison is exact unless you loosen it. `--match tools` compares the tool-name sequence and ignores arguments. `--ignore-args read_file.path,write_file` drops those fields, or every argument of a tool. `--unordered-reads` treats a run of consecutive read-only calls as a set. A tool is read-only when `tools/list` recorded `readOnlyHint: true`, or when you pass `--read-only read_file,stat_file`. The same flags work on `cassette diff`. `--no-color` prints the diff as plain text. A terminal gets color.

The child receives `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` pointed at the LLM proxy, and either `CASSETTE_MCP_URL` (Streamable HTTP, the default) or `CASSETTE_MCP_STDIO_PORT` (STDIO). An agent that already loads an `mcp.json` can take `--mcp-config` instead. Cassette starts one proxy per server, records each into its own session, and sets `CASSETTE_MCP_CONFIG` to a rewritten file that points every server at its proxy. On record, the OpenAI upstream defaults to `OPENAI_BASE_URL`, then `https://api.openai.com`. Streamable HTTP MCP needs `--mcp-upstream` while recording. STDIO recording is `--mcp-transport stdio --mcp-command <bin>`, with repeatable `--mcp-arg`. Strict replay reads upstreams from the file and does not connect to them. A mismatch prints `CASSETTE DIVERGED` and exits 1. Hybrid exits 1 when the tool trajectory or the final state differs.

`npx agent-cassette inspect agent.cassette.json` prints the sessions, the tool steps, and the final state.

### Vitest

```bash
npm i -D agent-cassette-vitest
```

`withCassette` records when `cassettes/<name>.cassette.json` is missing and replays it otherwise. The file sits next to the test. Strict replay needs no API key.

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

// cassettes/read-notes.cassette.json beside this file.
// A missing file records. The next run replays strict, with no API key.
test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

The same test is in [`examples/notes-agent`](examples/notes-agent/README.md). `runAgent` returns `{ answer }`.

<details>
<summary>Try it in 30 seconds</summary>

Node 20 or newer, and pnpm 10. `pnpm demo` builds the repo, records the notes agent against local fixtures, and replays that recording in-process. No API key.

```bash
git clone https://github.com/AnmolSahai/cassette.git
cd cassette
pnpm install && pnpm demo
```

</details>

## Try the notes agent

The suite above needs a recorded cassette from Actions. This one does not. `pnpm demo` uses local fixtures that sleep 300 ms, and it needs no API key.

<p align="center">
  <img alt="Terminal from pnpm demo. Live wall clock 1286ms, replay wall clock 12ms." src="assets/demo-terminal.svg" width="720" />
</p>

That frame is one `pnpm demo` run. The fixtures wait 300 ms on each exchange. The output was:

```text
answer: notes.txt says hello
recorded upstream: 1224ms
live wall clock: 1286ms
replay wall clock: 12ms
```

A second run on the same machine printed 1268 ms live and 13 ms replay. The committed cassette's upstream time is 1,219 ms (`cassette inspect` on `examples/notes-agent/cassettes/read-notes.cassette.json`). The 12 ms figure is in-process. `npx agent-cassette replay` still starts Node. A CLI replay of the notes agent finished in 0.26 s, and the five benchmark agents took 0.9 s to 1.8 s. The Vitest adapter does not start a child process. The notes test replayed in 53 ms.

## How it works

On record, the agent talks to Cassette's proxies. The LLM proxy forwards to Anthropic or OpenAI. The MCP proxy forwards to the server, over STDIO or Streamable HTTP. Both write into one `.cassette.json`, in commit order, with secrets redacted. On replay, the proxies answer from that file and do not call upstream.

```mermaid
flowchart LR
  Agent[Agent] --> Proxies[Cassette proxies]
  Proxies -->|record| Models[Anthropic and OpenAI]
  Proxies -->|record| Tools[MCP servers]
  Proxies -->|write| Tape[".cassette.json"]
  Tape -->|replay| Proxies
```

| Mode | What it does |
| --- | --- |
| `record` | Run the agent against the network. Redact, then append each exchange. |
| `replay-strict` | Serve each request from the unconsumed exchange with the same canonical hash. Identical calls stay in recorded order. Fail if a request has no match. |
| `replay-hybrid` | Serve MCP from the file. Call the LLM live. Compare the tool trajectory and the final state. |

LLM and MCP traffic can be split on hybrid replay because each provider and each MCP session has its own hash chain. JSON-RPC ids are not part of the match. Loopback LLM URLs are stored as `https://api.openai.com` or `https://api.anthropic.com`, so a later replay still matches after the listen port changes. New files are version 1.1. Version 1 files still load. See [docs/cassette-format.md](docs/cassette-format.md).

## Several MCP servers

Real agents talk to more than one MCP server. `--mcp-config` reads a Claude Code or Cursor `mcp.json`:

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "./notes"] },
    "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },
    "everything": { "url": "http://127.0.0.1:3000/mcp" }
  }
}
```

`stdio` servers (`command`) and streamable HTTP servers (`url`) can sit in the same file. Cassette starts one proxy per name, and each name is the cassette session id, so the calls stay in one `.cassette.json` without sharing a hash chain. It writes a rewritten config, `.cassette/mcp.json` unless you pass `--mcp-config-out`, and exports `CASSETTE_MCP_CONFIG` with that path.

Stdio entries in the rewritten file run the cassette stdio bridge with `--server <name>` (`node …/bridge.mjs --server filesystem`). `cassette mcp-bridge --server <name>` is the same bridge. HTTP entries are the proxy URL. The agent loads that file the same way it loaded the original, and passes each entry's `env` through so the bridge can see its port. Replay does not start any of the upstream servers. `--mcp-command` and `--mcp-upstream` still work for a single server.

[`examples/multi-mcp`](examples/multi-mcp/README.md) connects filesystem, memory, and everything from one agent. The official MCP SDK, the Vercel AI SDK, and LangChain each load the same rewritten file. The example shows the three loaders.

```bash
npx agent-cassette record --mcp-config examples/multi-mcp/mcp.json -- node --import tsx examples/multi-mcp/agent.ts
npx agent-cassette replay --mcp-config examples/multi-mcp/mcp.json -- node --import tsx examples/multi-mcp/agent.ts
```

Paths on `--mcp-config` are relative to `--cwd`, which defaults to the directory you ran the command from. The servers themselves start in the directory that contains the config, so `servers.mjs` and `fixtures` in that file stay relative to `examples/multi-mcp`.

## Fault injection: test how your agent fails

Strict replay answers with the recorded bytes. That tells you the happy path still matches. It does not tell you what the agent does when `write_file` is denied, when a tool times out, or when the model returns 529. `--fault` changes one replayed response and leaves the cassette file alone.

```bash
npx agent-cassette replay \
  --mcp-config mcp.json \
  --fault tool:write_file=error:EACCES \
  --fault server:filesystem:tool:read_text_file@1=latency:200 \
  --fault llm=error:529|overloaded \
  -- node --import tsx examples/multi-mcp/recover.ts
```

| Spec | What the agent sees |
| --- | --- |
| `tool:<name>=error:<message>` | MCP tool result `{ isError: true, content: [{ type: "text", text: "<message>" }] }`, the shape a server returns for a failed tool |
| `tool:<name>=error:<code>` | JSON-RPC error with that integer code, for example `-32602` |
| `tool:<name>=timeout:<ms>` | Wait, then drop the response |
| `tool:<name>=ratelimit` | HTTP 429 on streamable HTTP, and a JSON-RPC error whose `data.httpStatus` is 429 |
| `tool:<name>=latency:<ms>` | The recorded result, after the delay |
| `llm=error:529\|overloaded` | HTTP 529 and an `overloaded_error` body |
| `llm=ratelimit` | HTTP 429 and a `rate_limit_error` body |

`@<n>` limits the fault to the nth call of that tool, or the nth LLM call. `server:<name>:` limits it to one session. Repeat `--fault` for several specs. `withCassette` takes the same strings as `faults`. `run_cassette` takes them as `fault`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/fault-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/fault-light.svg" />
    <img alt="Replay with --fault tool:write_file=error:EACCES. The agent prints recovered: write_file denied (EACCES)." src="assets/fault-light.svg" width="720" />
  </picture>
</p>

That frame is a replay of [`examples/realistic-suite/recover.ts`](examples/realistic-suite/recover.ts). Both `write_file` calls came back `EACCES`. The process printed `recovered: write_file denied (EACCES)` and exited 0. The cassette file was not rewritten.

The replay summary lists every fault that fired:

```text
FAULTS
  filesystem tool write_file call 1: error EACCES
  filesystem tool write_file call 2: error EACCES
Strict replay did not fail on the recovery path after these faults.
```

A faulted tool makes the agent take a different path. Strict replay matches the call from the pool first, then applies the fault. Later calls that no longer match are still answered, instead of exiting 1. That is what lets a test assert that the agent retried or recovered. A fault run is usually paired with hybrid mode, so a live model can choose the recovery, or with an assertion on the agent's behavior. Hybrid still prints the trajectory diff. With a fault injected, that diff is informational and does not by itself fail the run. Latency does not open that recovery path: the recorded bytes still have to match.

[`examples/multi-mcp/recover.ts`](examples/multi-mcp/recover.ts) calls `write_file`, and on `EACCES` tries a fallback path once. The test records a successful write, replays with `--fault tool:write_file=error:EACCES`, and expects `recovered: write_file denied (EACCES)` while the write server stays stopped.

## See what changed (diff)

`cassette diff` compares two cassettes: the tool trajectory, the final answer, and, when the model is one with a known list price, the token and cost delta.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/diff-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/diff-light.svg" />
    <img alt="cassette diff of priority-sum and priority-sum-revised. Paths, get-sum arguments, and the final line differ. Input tokens 1695 to 1698. Cost stays $0.000314." src="assets/diff-light.svg" width="720" />
  </picture>
</p>

The two files are from the same suite run. `priority-sum` reads ticket 1842 and writes `7`. `priority-sum-revised` reads ticket 1901 and writes `5`. The CLI reported 6 tool steps and the final state. Input tokens moved from 1,695 to 1,698. Output stayed at 99. Cost stayed `$0.000314`. The full text is [`examples/realistic-suite/results/prompt-diff.txt`](examples/realistic-suite/results/prompt-diff.txt).

## Benchmarks

Five real TypeScript agents were recorded against the official MCP reference servers and `claude-haiku-4-5`, then strict-replayed with the model and the MCP server not contacted. Strict replay was exact on all five: same answer, exit 0. Hybrid matched 4 of 5 on that run. `memory-ai` skipped `search_nodes`. A later run matched that one too. The full table is [docs/benchmarks.md](docs/benchmarks.md). Numbers are from [benchmark run 48164137881](https://github.com/AnmolSahai/cassette/actions/runs/48164137881).

| Agent | What it is | Strict | Hybrid |
| --- | --- | --- | --- |
| `filesystem-sdk` | Anthropic SDK, stdio filesystem | exact | exact |
| `memory-ai` | Vercel AI SDK, memory server | exact | missed `search_nodes` |
| `everything-langchain` | LangChain, everything server | exact | exact |
| `http-memory` | Anthropic SDK, streamable HTTP | exact | exact |
| `sequential-sdk` | Anthropic SDK, sequential thinking | exact | exact |

The five recordings cost $0.015893. Record plus hybrid on that workflow cost $0.030678, about three cents. Strict replay spends $0. Whole-process replay was 0.9 s to 1.8 s, against 2.7 s to 3.9 s live. That clock includes starting Node.

The ten-case suite above is the longer measurement: 51,483 ms and $0.083478 live, 2,239 ms and $0 in Vitest. Per case that replay was 165 ms to 346 ms, because each case still opens three MCP sessions. The notes test, one session and two calls, was 53 ms.

## For AI coding agents

`agent-cassette-mcp-server` exposes five tools: list cassettes, inspect a run, diff two files, record or replay a command, and scaffold a Vitest regression. For a project outside this repo, after the package is on npm:

```bash
npx -y agent-cassette-mcp-server
```

Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`), and Windsurf (`~/.codeium/windsurf/mcp_config.json`) take the same server:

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

In this checkout, before that publish, the committed configs start `node packages/mcp-server/dist/bin.js`. Claude Code's project file is [`.mcp.json`](.mcp.json). Cursor's is [`.cursor/mcp.json`](.cursor/mcp.json) (`${workspaceFolder}`). Windsurf's snippet is [`plugins/windsurf/mcp_config.json`](plugins/windsurf/mcp_config.json). `claude --plugin-dir .` loads the plugin from this repo. The map is [docs/agents.md](docs/agents.md).

The workflow an agent should follow is [skills/cassette/SKILL.md](skills/cassette/SKILL.md) (the same text as [SKILL.md](SKILL.md)): find or record the broken run, freeze it, scaffold a test, replay offline until it passes, commit the cassette and the test. [llms.txt](llms.txt) is the one-screen spec. [evaluate.md](evaluate.md) is the mode picker.

<details>
<summary>Packages</summary>

All six are version 0.1.0 and are not published yet. The root package and `benchmarks` stay private.

| Package | What it is |
| --- | --- |
| [`agent-cassette`](packages/cli) | The `cassette` and `agent-cassette` binaries: record, replay, diff, inspect. |
| [`agent-cassette-core`](packages/core) | Schema, read and write, canonical hashing, strict and hash matching, redaction. No network. |
| [`agent-cassette-mcp-proxy`](packages/mcp-proxy) | STDIO and Streamable HTTP. Parsed JSON-RPC only. |
| [`agent-cassette-llm-proxy`](packages/llm-proxy) | OpenAI and Anthropic HTTP, including server-sent events. |
| [`agent-cassette-vitest`](packages/vitest) | `withCassette`. Records when the file is missing. |
| [`agent-cassette-mcp-server`](packages/mcp-server) | MCP server for coding agents. Bins `agent-cassette-mcp-server` and `cassette-mcp-server`. |

Change the format in `agent-cassette-core` and bump `CASSETTE_VERSION`. The other packages should call `recordInteraction`, `assertMatch`, and `assertIntegrity` instead of inventing a second schema.

</details>

<details>
<summary>Cassette format</summary>

A cassette is version `1.1` JSON. Version `1` files still load. Keys are written in a stable order, so a one-line change in a tool argument is a one-line Git diff. `version`, `name`, and `interactions` are the top level. Each frame is an LLM call or an MCP JSON-RPC exchange, with timing and a hash chain. Auth headers are stored as `[REDACTED]`.

The field list, a worked example, and the match rules are in [docs/cassette-format.md](docs/cassette-format.md).

</details>

<details>
<summary>Secret redaction</summary>

Before the file is written, default rules replace common API keys and auth material with `[REDACTED]`. That covers authorization headers (`authorization`, `x-api-key`, `cookie`, and the usual variants), body fields whose names are `apiKey`, `token`, `password`, `secret`, and the same family, and token shapes in text: `Bearer` tokens, `sk-…`, `AKIA…`, GitHub tokens, Slack tokens, and npm tokens.

It is not a DLP system. Prompts, tool arguments, and model output are stored as the agent sent them. Read a cassette before you commit it. Pass a custom `RedactionRule` when a secret does not match the defaults.

</details>

<details>
<summary>Limitations</summary>

- CLI replay includes process startup. The benchmark agents took 0.9 s to 1.8 s. The in-process demo was 12 ms. The notes Vitest replay was 53 ms. The ten-case suite replayed in 2,239 ms in Vitest, 165 ms to 346 ms per case.
- Hybrid calls the model again. It can miss. On the benchmark run linked above it matched 4 of 5. `--match tools`, `--ignore-args`, and `--unordered-reads` loosen that comparison. Strict replay stays exact.
- A long-lived Streamable HTTP GET is not resumed with `Last-Event-ID`. Events are sent again from the file.
- The npm packages are 0.1.0 and are not published yet. `npx agent-cassette` resolves after the Release workflow runs.
- `--fault` does not rewrite the cassette. LLM faults apply to the base-URL proxy. `--llm-preload` does not inject them.
- `--mcp-config` replay does not start the upstream servers. The agent has to load `CASSETTE_MCP_CONFIG` and spawn the stdio command that file names, passing that entry's `env` through. The official MCP SDK does that when you pass `env`.

</details>

<details>
<summary>Contributing</summary>

Node 20 or newer, and pnpm 10. CI runs lint, typecheck, test, and build.

```bash
pnpm install
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

Package boundaries, format changes, and what a pull request should say are in [CONTRIBUTING.md](CONTRIBUTING.md).

</details>

## License

MIT. See [LICENSE](LICENSE).

[Format](docs/cassette-format.md) · [Benchmarks](docs/benchmarks.md) · [Agents](docs/agents.md) · [Contributing](CONTRIBUTING.md)
