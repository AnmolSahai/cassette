# Cassette for coding agents

Claude Code, Cursor, and Windsurf should be able to pick up Cassette when a developer says a run broke. This page is the map of the files that make that possible. Nothing here is published to npm or to a plugin marketplace.

## What the agent reads

| File | Who loads it |
| --- | --- |
| `llms.txt` | An agent that fetches the repo and wants a one-screen spec. |
| `evaluate.md` | An agent deciding whether Cassette fits, and which mode to use. |
| `SKILL.md` and `skills/cassette/SKILL.md` | Claude Code, Cursor, and other Agent Skills loaders. The two files are the same text. `skills/cassette/` is the spec layout (`name` matches the directory). |
| MCP tools | A host that starts `cassette-mcp-server`. |

The skill's job is one workflow: find or record the broken run, freeze it, scaffold a Vitest test, replay offline until the test passes, commit the cassette and the test. Strict replay does not call a model. Hybrid is only for "does the live model still pick the same tools?"

## MCP server

Package `packages/mcp-server` (`cassette-mcp-server`). After `pnpm build`:

```bash
node packages/mcp-server/dist/bin.js
```

The process speaks stdio JSON-RPC. Tool descriptions stay short on purpose.

| Tool | Result |
| --- | --- |
| `list_cassettes` | Cassette files under a directory. |
| `inspect_cassette` | Sessions, tool trajectory, final state. |
| `diff_cassettes` | Whether two runs match on tools and final state. |
| `run_cassette` | `pass`, `diverged`, or `failed` for `record`, `replay`, or `hybrid`. |
| `scaffold_regression_test` | Source for a `withCassette` test, written to disk when `out` is set. |

`run_cassette` takes an argv array and does not invoke a shell. Replay is strict. A divergence does not rewrite the cassette.

The tests in that package use `@modelcontextprotocol/sdk`'s `Client`. One test records that client's own stdio session with `cassette record` and plays it back with `cassette replay`, so the server is exercised through Cassette itself. `src/launch.mjs` is the test entry that loads TypeScript before `dist/` exists. Hosts should run the built `dist/bin.js`.

## The ten-line test

Zero config means the cassette sits at `cassettes/<name>.cassette.json` next to the test. `withCassette` records when that file is missing and replays it otherwise.

```ts
import { expect, test } from "vitest";
import { withCassette } from "cassette-vitest";
import { runAgent } from "./agent.js";

test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

## Manifests

Build the server before a host starts it. The manifests point at `packages/mcp-server/dist/bin.js` in this checkout.

**Claude Code.** The repo is a plugin. From the checkout:

```bash
claude --plugin-dir .
```

`.claude-plugin/plugin.json` names the plugin `cassette`, points at `skills/`, and starts the server with `${CLAUDE_PLUGIN_ROOT}`. `.mcp.json` is the project config for opening this repo in Claude Code. It uses a path relative to the repo root, because a project session's cwd is the repo and `${CLAUDE_PLUGIN_ROOT}` is not set there.

**Cursor.** `.cursor/mcp.json` is the project server for this repo. `plugins/cursor/mcp.json` is the same snippet. `${workspaceFolder}` is the project root. In some other repo, point `args` at this checkout's `dist/bin.js`, or copy the skill folder to `.cursor/skills/cassette/`.

**Windsurf.** `plugins/windsurf/mcp_config.json` is a snippet for `~/.codeium/windsurf/mcp_config.json`. Replace `REPLACE_WITH_CASSETTE_CHECKOUT` with the absolute path of this repo. Windsurf does not load that file from the repo on its own.

## What a human still has to do

- Run `pnpm install` and `pnpm build` once so `dist/bin.js` exists.
- Publish is not done. `cassette-cli`, `cassette-vitest`, and `cassette-mcp-server` are `"private": true`. A public `npx cassette-mcp-server` needs someone to publish those packages to npm.
- The Claude Code plugin is not submitted to a marketplace. `claude --plugin-dir .` loads it from the checkout. A marketplace listing is a separate submission.
- Cursor and Windsurf have no registry entry. The JSON snippets are the install.
- An LLM API key is required only to record against a real model or to run hybrid. Strict replay and the Vitest example do not need one. The tests use local fakes.
- Read a cassette before committing it. Redaction does not remove prompts or tool arguments.
