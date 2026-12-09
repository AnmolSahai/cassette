# 35-second demo

The cassette is `benchmarks/cassettes/sequential-sdk.cassette.json`. The official Anthropic SDK takes two stateful steps on `@modelcontextprotocol/server-sequential-thinking`. The live recording was 3.4s and cost $0.003857. Strict replay was 1.1s, offline, and printed the same answer. Hybrid on that run picked the same two thoughts.

Spoken, while the command runs:

> This agent called Claude Haiku, then a stateful MCP tool, twice. The live run took 3.4 seconds. This is the same process with the network turned off.

```bash
export CASSETTE_BENCH_SCENARIO=sequential-sdk
export ANTHROPIC_MODEL=claude-haiku-4-5
export ANTHROPIC_API_KEY=sk-ant-replay-does-not-call-out
time node packages/cli/dist/bin.js replay \
  --cassette benchmarks/cassettes/sequential-sdk.cassette.json \
  -- node --import tsx benchmarks/src/agents/sequential-sdk.ts
```

What the audience should see:

- `BENCH {"answer":"FINAL two",...}` and exit 0.
- `time` reports about one second of real time, against 3.4s live. The model time in the cassette is 2.2s; replay still pays for starting Node and the MCP handshake.
- Nothing is contacted at `api.anthropic.com`. The dummy key is only a local header.

`pnpm build` once so `packages/cli/dist/bin.js` exists. The published equivalent is `npx agent-cassette replay --cassette benchmarks/cassettes/sequential-sdk.cassette.json -- node --import tsx benchmarks/src/agents/sequential-sdk.ts`. `http-memory` is the fastest replay in the table (0.9s) if the demo should show streamable HTTP instead.
