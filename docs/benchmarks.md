# Benchmarks

Cassette was recorded and replayed against five real TypeScript agents and the official MCP reference servers. Strict replay is offline: the model and the MCP server are not contacted. Hybrid replay serves MCP from the cassette and calls Anthropic again, then compares the tool trajectory and the final assistant text.

Live calls use `claude-haiku-4-5` with thinking disabled. Dollar figures use Anthropic's published list prices for that model: $1 / MTok input, $5 / MTok output, $0.10 / MTok cache read, $1.25 / MTok 5-minute cache write. `input_tokens` and `output_tokens` are taken from the cassette's `usage` objects. Cache tokens are added when the API reports them. Strict replay spends $0, so the dollars saved are the cost of the recorded run. Hybrid still pays for the live model calls; the saved amount is the recorded cost minus that second bill.

Live numbers are produced by [`.github/workflows/benchmarks.yml`](../.github/workflows/benchmarks.yml), which is the only place the Anthropic key is used. A local fake of the same five agents (scripted model, real MCP servers) is `pnpm bench:fake` and does not call Anthropic. That fake suite records, strict-replays, and hybrid-replays every scenario with the real MCP server stopped during replay.

## Results

The `ANTHROPIC_API_KEY` repository secret was not set when this branch's benchmark workflow ran (run `48144545110` failed in the "Require Anthropic API key" step, before any model call). There is no live token or dollar table yet. Re-run the workflow after adding the secret; it writes `benchmarks/results/live.json` and the cassettes, and fails closed if a cassette still contains a key.

What the fake suite did prove, on Node 22, against the real reference servers:

| Scenario | Transport | Strict replay | Hybrid replay | Tool calls |
| --- | --- | --- | --- | --- |
| filesystem-sdk | stdio | exact | exact | 2 |
| memory-ai | stdio | exact | exact | 2 |
| everything-langchain | stdio | exact | exact | 2 |
| http-memory | streamable HTTP | exact | exact | 2 |
| sequential-sdk | stdio | exact | exact | 2 |

Those runs use a scripted model, so the wall clock is process startup (about 0.6–1.2s) and is not a model-latency number. The live table, once the secret exists, is the one that compares Claude's latency to offline replay. Columns to fill from `live.json`: live wall ms, strict replay wall ms, tool calls, input/output tokens, estimated USD, USD saved by strict replay (the full recorded cost, because replay spends $0), and whether hybrid was exact.

Wall clocks are the `cassette` process, including proxy startup and the agent. `recordedUpstreamMs` is the sum of interaction `durationMs`. Strict exact means the replay exited 0 and printed the same `BENCH` answer as the recording.

## Scenarios

| Id | Agent | MCP server | What it does |
| --- | --- | --- | --- |
| `filesystem-sdk` | `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk` over stdio | `@modelcontextprotocol/server-filesystem` | Reads `hello.txt`, then `note.txt` |
| `memory-ai` | Vercel AI SDK (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/mcp`) | `@modelcontextprotocol/server-memory` | Creates an entity, then searches for it |
| `everything-langchain` | `@langchain/anthropic` and `@langchain/mcp-adapters` (legacy initialize) | `@modelcontextprotocol/server-everything` | `echo`, then `get-sum` |
| `http-memory` | `@anthropic-ai/sdk` and `StreamableHTTPClientTransport` | memory server on streamable HTTP | Same graph writes as `memory-ai`, over SSE |
| `sequential-sdk` | `@anthropic-ai/sdk` and the MCP SDK | `@modelcontextprotocol/server-sequential-thinking` | Two stateful thought steps |

Tool arguments are relative (`hello.txt`, entity name `Ada`) so a cassette does not embed the machine's absolute path. Prompts ask for one exact final line, which is what hybrid compares.

## Reproduce

Node 22 or newer (the reference servers' `engines` field says 24; they run on 22). pnpm 10. No OpenAI key.

```bash
pnpm install
pnpm build
pnpm bench:fake
```

`pnpm bench:fake` records each agent against a local scripted Anthropic server and the real MCP server, then strict-replays with that server stopped, then hybrid-replays against the script. It writes `benchmarks/results/fake.json` and refuses to keep a cassette that still contains a secret.

Live runs happen in GitHub Actions. The workflow triggers on `workflow_dispatch` and on pushes to `bench/**`. It fails immediately if the `ANTHROPIC_API_KEY` repository secret is missing, runs the fake suite, runs `packages/llm-proxy/src/live.test.ts` against Anthropic, runs `pnpm exec tsx benchmarks/src/run.ts --live`, scans the cassettes, and uploads `benchmarks/results/live.json` plus `benchmarks/cassettes/`. The key is never printed. Cassettes are redacted by Cassette and scanned again before upload.

To replay a committed cassette offline:

```bash
export CASSETTE_BENCH_SCENARIO=filesystem-sdk
export ANTHROPIC_API_KEY=sk-ant-replay-does-not-call-out
export ANTHROPIC_MODEL=claude-haiku-4-5
node packages/cli/dist/bin.js replay \
  --cassette benchmarks/cassettes/filesystem-sdk.cassette.json \
  -- node --import tsx benchmarks/src/agents/filesystem-sdk.ts
```

The dummy key is sent only as far as the local proxy. Strict replay does not forward it.

## Gaps

- The CLI records through `cassette-llm-proxy` and `cassette-mcp-proxy` into one shared cassette. Streamable HTTP POST responses that arrive as SSE are replayed from that file, including `mcp-session-id`. A long-lived GET stream still does not resume with `Last-Event-ID`; events are sent again from the cassette. These reference servers answer GET with 405, which the clients treat as "no side channel."
- The five agents speak the 2025 `initialize` handshake (`protocolVersionDiscovery: false`, LangChain `mode: "legacy"`). The reference servers also serve 2026-07-28 `server/discover`. That request shape is not in this suite.
- `@anthropic-ai/sdk` 1.18 has no `temperature` field on `messages.create`. These runs send `thinking: { type: "disabled" }` so Haiku does not spend the output budget on reasoning. Hybrid replay still needs the model to repeat the same tool arguments and the same final line. A wording change is a hybrid miss, not a Cassette mismatch.
- Vercel AI SDK treats `ANTHROPIC_BASE_URL` as already including `/v1`, except for the literal host `https://api.anthropic.com`. Cassette sets the bare proxy origin, so the memory agent passes `${ANTHROPIC_BASE_URL}/v1` as `baseURL`. The official SDK and LangChain want the bare origin.
- Overlapping calls are stored in completion order. Strict replay has to issue them in that order.
- There is no OpenAI key here, so the live proxy tests skip OpenAI. The workflow runs the Anthropic cases.
