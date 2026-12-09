# Notes agent

A small agent that asks an OpenAI-compatible model to read `notes.txt`, calls `read_file` on an MCP server, and returns the model's final answer. The committed cassette is `cassettes/read-notes.cassette.json`. Replay does not call a model or an MCP server. The test imports `withCassette` from `agent-cassette-vitest`.

```bash
pnpm exec vitest run examples/notes-agent/read-notes.test.ts
```

The test prints the recorded upstream time and the offline replay time. The recording was made against local fixtures that waited 300ms on each exchange, so the cassette's upstream time is about a second and the replay finishes well under that. LLM requests are stored as `https://api.openai.com/...`. The `openaiUpstream` and `mcpUpstream` values in the file are the fixture addresses from that recording. Strict replay does not connect to them.

Refresh the cassette and print both wall clocks:

```bash
pnpm demo
pnpm demo -- --write
```

`--write` replaces `cassettes/read-notes.cassette.json`. The demo bearer token is redacted. Read the file before committing a new recording.
