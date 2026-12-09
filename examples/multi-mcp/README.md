# Three MCP servers, one agent

`mcp.json` names filesystem, memory, and everything. The committed commands are small stdio stand-ins (`servers.mjs`) with the same tool names: `read_text_file`, `create_entities`, and `echo`. The official `@modelcontextprotocol/server-*` packages declare Node >= 24 and do not answer on this repo's Node 20 CI. Swap the args for those packages when you are on Node 24:

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "./fixtures"] },
    "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },
    "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] }
  }
}
```

Cassette starts one proxy per name. The agent keeps loading an mcp.json. It reads `CASSETTE_MCP_CONFIG` when Cassette sets it, and `./mcp.json` otherwise.

```bash
pnpm install && pnpm build
node packages/cli/dist/bin.js record --mcp-config examples/multi-mcp/mcp.json -- node --import tsx examples/multi-mcp/agent.ts
node packages/cli/dist/bin.js replay --mcp-config examples/multi-mcp/mcp.json -- node --import tsx examples/multi-mcp/agent.ts
```

Replay does not start the three servers. The rewritten file is `.cassette/mcp.json` in the working directory. Stdio entries run `node …/bridge.mjs --server <name>` with `CASSETTE_MCP_STDIO_PORT` in that entry's `env`. HTTP entries are the proxy URL. The server processes use the config file's directory as their working directory.

The official MCP SDK loader is `connectOfficial` in `loaders.ts`. The same file shows the Vercel AI SDK (`connectAiSdk`) and LangChain (`connectLangChain`). Pass the config entry's `env` through. The SDK merges it with `PATH`.

`recover.ts` calls `write_file`. On `EACCES` it tries `notes.txt.bak` once, then prints `recovered: write_file denied (EACCES)`.

```bash
node packages/cli/dist/bin.js replay \
  --mcp-config mcp.json \
  --fault tool:write_file=error:EACCES \
  -- node --import tsx examples/multi-mcp/recover.ts
```

A fault run is usually paired with `--hybrid`, so a live model can choose the recovery, or with an assertion like the one in `recover.test.ts`. Strict replay does not fail only because that recovery called `write_file` a second time.
