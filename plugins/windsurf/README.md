# Windsurf

`mcp_config.json` is a snippet for `~/.codeium/windsurf/mcp_config.json`. Windsurf does not load it from this repo.

Before the npm publish, replace `REPLACE_WITH_CASSETTE_CHECKOUT` with the absolute path of this checkout and run `pnpm build` so `packages/mcp-server/dist/bin.js` exists.

After `agent-cassette-mcp-server` is on npm, the same slot can start the published server:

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

`cassette-mcp-server` is the same binary. The CLI in either setup is `npx agent-cassette`.
