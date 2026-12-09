# Support-ops suite

Ten tasks for one agent. It loads filesystem, memory, and everything from `mcp.json` through Cassette's `--mcp-config`, then calls `claude-haiku-4-5` or `gpt-4o-mini`. `triage-login` is the long run: a runbook of filesystem reads, a memory write, a sum, and a note, with two reads requested in one turn. The other nine tasks are shorter and use a different slice of the same servers.

Strict replay of the committed cassettes needs no API key. The reference servers are not started on replay. Live recording happens in [`.github/workflows/benchmarks.yml`](../../.github/workflows/benchmarks.yml) (`realistic-suite`), which is the only place the keys are used. That job records the suite three times, writes `results/live.json`, and diffs `priority-sum` against `priority-sum-revised`.

`recover.ts` writes `out/note.txt`. On `EACCES` it tries `out/note.txt.bak` once.

```bash
pnpm install && pnpm build
node packages/cli/dist/bin.js replay \
  --cwd examples/realistic-suite \
  --cassette cassettes/write-recover.cassette.json \
  --mcp-config mcp.json \
  --fault tool:write_file=error:EACCES \
  -- node --import tsx recover.ts
```

The Vitest file replays whatever cassettes are already in `cassettes/`. A missing LLM cassette is skipped, so `pnpm test` stays offline. `pnpm exec tsx examples/realistic-suite/measure.ts` records when those files are absent and both API keys are set. A second run, with the files present, only replays.
