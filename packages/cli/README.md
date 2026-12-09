# agent-cassette

CLI for [Cassette](https://github.com/AnmolSahai/cassette). Records an AI agent run into a `.cassette.json` file and replays it offline.

```bash
npm install --save-dev agent-cassette
npx agent-cassette record --mcp-upstream http://127.0.0.1:4011 -- node agent.js
npx agent-cassette replay -- node agent.js
```

`cassette` and `agent-cassette` are the same binary. `npx agent-cassette --help` lists every flag.

The child receives `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, and either `CASSETTE_MCP_URL` or `CASSETTE_MCP_STDIO_PORT`. Replay is strict unless `--hybrid` is set. Node 20 or newer. MIT licensed.
