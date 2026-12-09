# Cassette evaluation

```yaml
name: cassette
node: ">=20"
package_manager: pnpm@10
binary: cassette
binary_alias: agent-cassette
npm_package: agent-cassette
mcp_package: agent-cassette-mcp-server
mcp_bin: agent-cassette-mcp-server
mcp_bin_alias: cassette-mcp-server
checkout_cli: packages/cli/dist/bin.js
checkout_mcp: packages/mcp-server/dist/bin.js
vitest: withCassette
config: zero
integration_lines: 8
needs_api_key:
  record_against_real_model: true
  replay_strict: false
  hybrid: true
```

## Capabilities

- Record OpenAI and Anthropic HTTP calls and MCP JSON-RPC (stdio and streamable HTTP) into one `.cassette.json`.
- Replay strict: 100% offline. Fail when a request or tool argument diverges.
- Replay hybrid (`replay-hybrid`): MCP from the cassette, LLM live. Fail when the tool trajectory or the final state differs. `--match tools`, `--ignore-args`, and `--unordered-reads` loosen the tool comparison. Default is exact.
- Diff two cassettes on tool trajectory and final state.
- Inspect sessions, tool steps, and final state.
- Vitest: `withCassette(name, fn)` records when the file is missing and replays otherwise.

## Install

Published packages, Node 20 or newer:

```bash
npm install --save-dev agent-cassette agent-cassette-vitest
npx agent-cassette record --mcp-upstream http://127.0.0.1:4011 -- node agent.js
npx agent-cassette replay -- node agent.js
npx -y agent-cassette-mcp-server
```

`cassette` and `agent-cassette` are the same CLI. From this repo, before the first publish, build and use the checkout binaries:

```bash
pnpm install
pnpm build
node packages/cli/dist/bin.js --help
node packages/mcp-server/dist/bin.js
```

Publishing is the manual Release workflow (`.github/workflows/release.yml`). It defaults to `--dry-run`.

## Quickstart

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

Put the recording at `cassettes/read-notes.cassette.json` next to the test. No `dir` option. `runAgent` returns `{ answer }`.

## Which mode

| Need | Mode |
| --- | --- |
| Capture a live run | `npx agent-cassette record -- <command>` |
| Regression with no network and no API key | `npx agent-cassette replay -- <command>` or `withCassette` |
| Live model, frozen tools | `npx agent-cassette replay --hybrid -- <command>` |
| See what a cassette did | `npx agent-cassette inspect <file>` |
| See what changed between two runs | `npx agent-cassette diff <left> <right>` |

Do not use Cassette for a pure function with no LLM or MCP calls. Do not commit a cassette that still contains a secret. Default redaction is best-effort. Prompts and tool arguments are kept on purpose.

## Agent entry points

- Skill: `skills/cassette/SKILL.md` (same text as root `SKILL.md`)
- MCP tools: `list_cassettes`, `inspect_cassette`, `diff_cassettes`, `run_cassette`, `scaffold_regression_test`
- Human map: `docs/agents.md`
- Spec index: `llms.txt`
