# 35-second demo

One command turns a live MCP agent run into an offline replay. The cassette in this script is `benchmarks/cassettes/filesystem-sdk.cassette.json`: the official Anthropic SDK reads two files through `@modelcontextprotocol/server-filesystem`. The live recording called Claude Haiku 4.5. Replay does not.

The live cassette is not in the tree until the benchmark workflow has an `ANTHROPIC_API_KEY` secret. After that run, read the filesystem row in [benchmarks.md](benchmarks.md) for the live seconds and the cost.

Spoken, while the command runs:

> This test called Claude, then the filesystem MCP server, twice. The recording took the live time in the benchmarks table. Replay is the same process, with the network turned off.

```bash
export CASSETTE_BENCH_SCENARIO=filesystem-sdk
export ANTHROPIC_MODEL=claude-haiku-4-5
export ANTHROPIC_API_KEY=sk-ant-replay-does-not-call-out
time node packages/cli/dist/bin.js replay \
  --cassette benchmarks/cassettes/filesystem-sdk.cassette.json \
  -- node --import tsx benchmarks/src/agents/filesystem-sdk.ts
```

What the audience should see:

- The process prints `BENCH {"answer":"FINAL alpha beta",...}` and exits 0.
- `time` reports well under a second of real time. The live run was the multi-second row in [benchmarks.md](benchmarks.md).
- Nothing is listening on `api.anthropic.com`. Unplug the network and run it again; the answer does not change.

`pnpm build` once before the demo so `packages/cli/dist/bin.js` exists. The dummy key is only a local header. Strict replay never forwards it.

If the live table shows a larger speedup on another scenario, swap the cassette path, `CASSETTE_BENCH_SCENARIO`, and the agent file for that row. The command shape stays the same.
