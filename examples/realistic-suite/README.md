# Support-ops suite

Ten tasks for one agent. It loads filesystem, memory, and everything from `mcp.json` through Cassette's `--mcp-config`, then calls `claude-haiku-4-5` or `gpt-4o-mini`. `triage-login` is the long run: a runbook of filesystem reads, a memory write, a sum, and a note, with two reads requested in one turn. The other nine tasks are shorter and use a different slice of the same servers.

Strict replay of the committed cassettes needs no API key. The reference servers are not started on replay. `pnpm test` replays all ten cases.

Live numbers are from [benchmark run 48231222913](https://github.com/AnmolSahai/cassette/actions/runs/48231222913). Run 1 was 51,483 ms and $0.083478. Strict Vitest replay was 2,239 ms and $0. Three live runs: tool trajectories differed in 7 of 20 comparisons, answers in 1 of 20, replay in 0 of 30. The job, three recordings plus the prompt-change cassette, cost $0.254268. Rows are `results/live.json`.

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
