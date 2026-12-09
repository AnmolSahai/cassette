# Benchmarks

Cassette was recorded and replayed against six real TypeScript agents and the official MCP reference servers. Strict replay is offline: the model and the MCP server are not contacted. Hybrid replay serves MCP from the cassette and calls the model again, then compares the tool trajectory and the final assistant text.

Anthropic calls use `claude-haiku-4-5` with thinking disabled. Dollar figures use Anthropic's published list prices for that model: $1 / MTok input, $5 / MTok output, $0.10 / MTok cache read, $1.25 / MTok 5-minute cache write. OpenAI calls use `gpt-4o-mini`. Dollar figures use OpenAI's published standard prices: $0.15 / MTok input, $0.60 / MTok output, $0.075 / MTok cached input. Anthropic usage is `input_tokens` and `output_tokens`. OpenAI chat usage is `prompt_tokens` and `completion_tokens` (cached tokens are split out of the prompt total). A streamed body uses the last usage object, which is `response.completed` or the chat usage chunk before `[DONE]`. Strict replay spends $0, so the dollars saved are the cost of the recorded run. Hybrid still pays for the live model calls; the saved amount is the recorded cost minus that second bill.

Live numbers are produced by [`.github/workflows/benchmarks.yml`](../.github/workflows/benchmarks.yml). The Anthropic key is used by the `live` job. The OpenAI key is used by the `openai-live` job. A local fake of the same agents (scripted model, real MCP servers) is `pnpm bench:fake` and does not call either provider. That fake suite records, strict-replays, and hybrid-replays every scenario with the real MCP server stopped during replay.

## Results

Measured on `claude-haiku-4-5` in [benchmark run 48164137881](https://github.com/AnmolSahai/cassette/actions/runs/48164137881). The cassettes are `benchmarks/cassettes/` and the raw rows are `benchmarks/results/live.json`. Auth headers in those files are `[REDACTED]`. Strict replay was exact for all five agents: same answer, exit 0, MCP server not running. Hybrid was exact for four of five.

| Scenario | Transport | Live | Strict replay | Speedup | Tools | Tokens in / out | Recorded cost | Saved on strict replay | Hybrid |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| filesystem-sdk | stdio | 3.0s | 1.1s | 2.7× | 2 | 1,861 / 105 | $0.002386 | $0.002386 | exact |
| memory-ai | stdio | 3.9s | 1.0s | 4.0× | 2 | 3,157 / 200 | $0.004157 | $0.004157 | missed `search_nodes` |
| everything-langchain | stdio | 3.5s | 1.8s | 2.0× | 2 | 1,692 / 119 | $0.002287 | $0.002287 | exact |
| http-memory | streamable HTTP | 2.7s | 0.9s | 2.8× | 2 | 2,596 / 122 | $0.003206 | $0.003206 | exact |
| sequential-sdk | stdio | 3.4s | 1.1s | 3.2× | 2 | 2,787 / 214 | $0.003857 | $0.003857 | exact |
| **All five** | | | | | **10** | **12,093 / 760** | **$0.015893** | **$0.015893** | **4 / 5** |

Wall clocks are the whole `cassette` process. The model and tool time inside the recording (`recordedUpstreamMs`) was 1.6s, 2.7s, 1.6s, 1.7s, and 2.2s. Replay still starts Node, tsx, and the MCP handshake, so the fastest replay was 0.9s rather than a few milliseconds. Strict replay spends $0, so the saved column is the recorded cost. Replaying every cassette once saves $0.015893.

That run also paid for hybrid, which calls Anthropic again. Hybrid cost $0.014785. One case (filesystem) spent $0.000072 more on the second call than on the recording. The workflow total for record plus hybrid was **$0.030678**. No cache tokens were reported.

`memory-ai` strict replay was exact. On this recording, hybrid called `create_entities` and then answered `FINAL Ada keeps cassettes` without `search_nodes`, so the cassette still had that call left. A second workflow run ([48166453311](https://github.com/AnmolSahai/cassette/actions/runs/48166453311)) was strict-exact for all five again, and `memory-ai` hybrid matched that time. Hybrid for that agent is 1/2. The workflow does not fail the job on a hybrid miss when strict replay passed. The table and the committed cassettes are from run 48164137881.

### OpenAI

Measured on `gpt-4o-mini` in [benchmark run 48227930355](https://github.com/AnmolSahai/cassette/actions/runs/48227930355). The cassette is `benchmarks/cassettes/openai-filesystem.cassette.json` and the raw row is `benchmarks/results/openai-live.json`. `authorization` and `openai-organization` are `[REDACTED]`. `x-request-id` is kept. Strict replay was exact: same answer, exit 0, filesystem server not running. Hybrid was exact.

| Scenario | Transport | Live | Strict replay | Speedup | Tools | Tokens in / out | Recorded cost | Saved on strict replay | Hybrid |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| openai-filesystem | stdio | 3.8s | 1.0s | 3.7× | 2 | 897 / 36 | $0.000156 | $0.000156 | exact |

The recording's upstream time was 2.6s. Strict replay spends $0. Hybrid called `gpt-4o-mini` again and matched the tool trajectory and `FINAL alpha beta`, at the same $0.000156. Record plus hybrid was **$0.000312**. No cache tokens were reported. The same run's proxy live tests (chat, responses, streaming, tools, the fetch interceptor, the CLI, and the Vercel AI SDK) used 244 input tokens and 72 output tokens, about **$0.000080**.

## Realistic suite

[`examples/realistic-suite`](../examples/realistic-suite/README.md) is ten Vitest cases on one agent. Each case uses filesystem, memory, and everything through `--mcp-config`. Five call `claude-haiku-4-5`. Five call `gpt-4o-mini`. `triage-login` made 12 tool calls, two of them in one model response. Prices are the same list prices as the tables above. OpenAI cached input is priced at $0.075 / MTok and is not included in the uncached input total.

Measured in [run 48231222913](https://github.com/AnmolSahai/cassette/actions/runs/48231222913). The cassettes are `examples/realistic-suite/cassettes/`. The raw rows are `examples/realistic-suite/results/live.json`. Auth headers are `[REDACTED]`.

| | Live, run 1 | Strict replay, Vitest |
| --- | --- | --- |
| Wall clock | 51,483 ms | 2,239 ms |
| Cost | $0.083478 | $0 |

The job recorded the ten cases three times, then one extra `priority-sum` prompt for `cassette diff`.

| Live run | Wall clock |
| --- | --- |
| 1 | 51,483 ms |
| 2 | 49,158 ms |
| 3 | 49,672 ms |

Runs 2 and 3 were compared with the first recording. 20 comparisons. Tool trajectories differed in 7 (`triage-billing`, `playbook-read`, and `priority-sum` on both later runs, and `urgent-ticket` on run 2). Final answers differed in 1: run 2 of `urgent-ticket` replied `FINAL ticket-1904` instead of `FINAL 1842`. Strict replay of the first recording, 30 passes, differed 0 times. Per-case Vitest replay was 165 ms to 346 ms.

Three recordings plus the prompt-change cassette cost **$0.254268**. The prompt change itself was $0.000314, the same as the original `priority-sum` recording. Its diff moved input tokens from 1,695 to 1,698 and left output at 99, so the list-price delta was $0.000000. The diff text is `examples/realistic-suite/results/prompt-diff.txt`.

## Scenarios

| Id | Agent | MCP server | What it does |
| --- | --- | --- | --- |
| `filesystem-sdk` | `@anthropic-ai/sdk` and `@modelcontextprotocol/sdk` over stdio | `@modelcontextprotocol/server-filesystem` | Reads `hello.txt`, then `note.txt` |
| `memory-ai` | Vercel AI SDK (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/mcp`) | `@modelcontextprotocol/server-memory` | Creates an entity, then searches for it |
| `everything-langchain` | `@langchain/anthropic` and `@langchain/mcp-adapters` (legacy initialize) | `@modelcontextprotocol/server-everything` | `echo`, then `get-sum` |
| `http-memory` | `@anthropic-ai/sdk` and `StreamableHTTPClientTransport` | memory server on streamable HTTP | Same graph writes as `memory-ai`, over SSE |
| `sequential-sdk` | `@anthropic-ai/sdk` and the MCP SDK | `@modelcontextprotocol/server-sequential-thinking` | Two stateful thought steps |
| `openai-filesystem` | `openai` and `@modelcontextprotocol/sdk` over stdio | `@modelcontextprotocol/server-filesystem` | Reads `hello.txt`, then `note.txt` |

Tool arguments are relative (`hello.txt`, entity name `Ada`) so a cassette does not embed the machine's absolute path. Prompts ask for one exact final line, which is what hybrid compares.

## Reproduce

Node 22 or newer (the reference servers' `engines` field says 24; they run on 22). pnpm 10. The fake suite needs no API key.

```bash
pnpm install
pnpm build
pnpm bench:fake
```

`pnpm bench:fake` records each agent against a local scripted model server and the real MCP server, then strict-replays with that server stopped, then hybrid-replays against the script. It writes `benchmarks/results/fake.json` and refuses to keep a cassette that still contains a secret.

Live runs happen in GitHub Actions. The workflow triggers on `workflow_dispatch` and on pushes to `bench/**` or `cursor/openai-live-4cb5`. The Anthropic job fails immediately if `ANTHROPIC_API_KEY` is missing. The `openai-live` job fails immediately if `OPENAI_API_KEY` is missing, then records and strict-replays real Chat Completions and Responses calls (including SSE and tool calls) through the proxy, the fetch interceptor, and the CLI, then runs `pnpm exec tsx benchmarks/src/run.ts --live --only openai-filesystem`. Neither job prints the key. Cassettes are redacted by Cassette and scanned again before upload.

To replay a committed cassette offline:

```bash
export CASSETTE_BENCH_SCENARIO=filesystem-sdk
export ANTHROPIC_API_KEY=sk-ant-replay-does-not-call-out
export ANTHROPIC_MODEL=claude-haiku-4-5
node packages/cli/dist/bin.js replay \
  --cassette benchmarks/cassettes/filesystem-sdk.cassette.json \
  -- node --import tsx benchmarks/src/agents/filesystem-sdk.ts
```

The dummy key is sent only as far as the local proxy. Strict replay does not forward it. The published CLI is `npx agent-cassette replay` with the same flags.

## Gaps

- Replay wall clock stays near a second because the agent process still starts. The vitest adapter, which does not spawn that process, is the path that finishes in tens of milliseconds.
- Hybrid compares the LLM tool sequence and the MCP tool sequence separately. A model that returns two tool calls in one response, and a later run that alternates, still match. A skipped or reworded tool call does not. `memory-ai` hybrid skipped `search_nodes`.
- The CLI records through `agent-cassette-llm-proxy` and `agent-cassette-mcp-proxy` into one shared cassette. Streamable HTTP POST responses that arrive as SSE are replayed from that file, including `mcp-session-id`. A long-lived GET stream still does not resume with `Last-Event-ID`; events are sent again from the cassette. These reference servers answer GET with 405, which the clients treat as "no side channel."
- `claude-haiku-4-5` rejects a `temperature` field. LangChain's default sampling parameter has to be cleared or the request is a 400.
- The five agents speak the 2025 `initialize` handshake (`protocolVersionDiscovery: false`, LangChain `mode: "legacy"`). The reference servers also serve 2026-07-28 `server/discover`. That request shape is not in this suite.
- `@anthropic-ai/sdk` 1.18 has no `temperature` field on `messages.create`. These runs send `thinking: { type: "disabled" }` so Haiku does not spend the output budget on reasoning. Hybrid replay still needs the model to repeat the same tool arguments and the same final line. A wording change is a hybrid miss, not a Cassette mismatch.
- Vercel AI SDK treats `ANTHROPIC_BASE_URL` as already including `/v1`, except for the literal host `https://api.anthropic.com`. Cassette sets the bare proxy origin, so the memory agent passes `${ANTHROPIC_BASE_URL}/v1` as `baseURL`. The official SDK and LangChain want the bare origin.
- Strict replay matches each request to the earliest unused exchange with the same canonical hash, so parallel calls can finish in any order. Identical calls still replay in recorded order. Hybrid still compares the tool trajectory. `--match tools`, `--ignore-args`, and `--unordered-reads` loosen that comparison.
- OpenAI's official SDK base URL includes `/v1`. Cassette's `OPENAI_BASE_URL` is the proxy origin, so the OpenAI agent appends `/v1` when it is missing. Node's fetch can decompress a brotli body and still leave `content-encoding: br`. The proxy treats a failed inflate as an already-decoded body, and it asks upstream for `accept-encoding: identity`.
