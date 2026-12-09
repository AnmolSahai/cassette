import { createCassette, recordInteraction, type Cassette, type InteractionDraft } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { diffCassettes, diffTrajectories, trajectoryOf } from "./trajectory.js";

describe("hybrid tool trajectory", () => {
  it("treats the same calls as the same trajectory when LLM and MCP frames are interleaved differently", () => {
    const batched = cassetteOf([llmTool("one"), llmTool("two"), mcpTool("one"), mcpTool("two"), llmText("FINAL two")]);
    const stepped = cassetteOf([llmTool("one"), mcpTool("one"), llmTool("two"), mcpTool("two"), llmText("FINAL two")]);
    const diff = diffTrajectories(trajectoryOf(batched), trajectoryOf(stepped));
    expect(diff.sameTools).toBe(true);
    expect(diff.sameFinalState).toBe(true);
    expect(diff.same).toBe(true);
  });

  it("still reports a different MCP call", () => {
    const left = cassetteOf([llmTool("one"), mcpTool("one"), llmText("FINAL one")]);
    const right = cassetteOf([llmTool("two"), mcpTool("two"), llmText("FINAL one")]);
    const diff = diffTrajectories(trajectoryOf(left), trajectoryOf(right));
    expect(diff.sameTools).toBe(false);
    expect(diff.sameFinalState).toBe(true);
    expect(diff.text).toContain("sequentialthinking");
    expect(diff.text).toContain("  1 - ");
    expect(diff.text).toContain("  1 + ");
    expect(diff.text).toContain("thought");
  });

  it("compares tool names only when match is tools", () => {
    const left = cassetteOf([mcpTool("one"), llmText("FINAL")]);
    const right = cassetteOf([mcpTool("two"), llmText("FINAL")]);
    const exact = diffCassettes(left, right);
    const names = diffCassettes(left, right, { match: "tools" });
    expect(exact.same).toBe(false);
    expect(names.sameTools).toBe(true);
    expect(names.same).toBe(true);
    expect(names.text).toContain("no differences");
  });

  it("ignores one argument path and still compares the rest", () => {
    const left = cassetteOf([mcpArgs("write_file", { path: "a.txt", text: "old" })]);
    const right = cassetteOf([mcpArgs("write_file", { path: "a.txt", text: "new" })]);
    const otherPath = cassetteOf([mcpArgs("write_file", { path: "b.txt", text: "new" })]);
    expect(diffCassettes(left, right, { ignoreArgs: ["write_file.text"] }).sameTools).toBe(true);
    expect(diffCassettes(left, otherPath, { ignoreArgs: ["write_file.text"] }).sameTools).toBe(false);
    expect(diffCassettes(left, right, { ignoreArgs: ["write_file"] }).sameTools).toBe(true);
  });

  it("treats consecutive read-only calls as a set", () => {
    const left = cassetteOf([
      mcpArgs("read_a", { path: "a" }),
      mcpArgs("read_b", { path: "b" }),
      mcpArgs("write_file", { path: "c" }),
    ]);
    const swapped = cassetteOf([
      mcpArgs("read_b", { path: "b" }),
      mcpArgs("read_a", { path: "a" }),
      mcpArgs("write_file", { path: "c" }),
    ]);
    const moved = cassetteOf([
      mcpArgs("read_a", { path: "a" }),
      mcpArgs("write_file", { path: "c" }),
      mcpArgs("read_b", { path: "b" }),
    ]);
    const options = { unorderedReads: true, readOnly: ["read_a", "read_b"] };
    expect(diffCassettes(left, swapped, options).sameTools).toBe(true);
    expect(diffCassettes(left, moved, options).sameTools).toBe(false);
    expect(diffCassettes(left, swapped).sameTools).toBe(false);
  });

  it("reads readOnlyHint from tools/list", () => {
    const left = cassetteOf([
      toolsList(),
      mcpArgs("read_file", { path: "a" }),
      mcpArgs("stat_file", { path: "b" }),
    ]);
    const swapped = cassetteOf([
      toolsList(),
      mcpArgs("stat_file", { path: "b" }),
      mcpArgs("read_file", { path: "a" }),
    ]);
    expect(diffCassettes(left, swapped, { unorderedReads: true }).sameTools).toBe(true);
  });

  it("prints a field diff, token delta, and optional color", () => {
    const left = cassetteOf([
      llmTool("one", { model: "gpt-4o-mini", usage: { prompt_tokens: 10, completion_tokens: 4 } }),
      mcpArgs("read_file", { path: "notes.txt" }),
    ]);
    const right = cassetteOf([
      llmTool("two", { model: "gpt-4o-mini", usage: { prompt_tokens: 12, completion_tokens: 4 } }),
      mcpArgs("read_file", { path: "other.txt" }),
    ]);
    const diff = diffCassettes(left, right);
    expect(diff.text).toContain("path");
    expect(diff.text).toContain('- "notes.txt"');
    expect(diff.text).toContain('+ "other.txt"');
    expect(diff.text).toContain("tokens");
    expect(diff.text).toContain("input  10 -> 12  (+2)");
    expect(diff.text).toContain("cost");
    expect(diff.text).not.toContain("\u001b[");
    const colored = diffCassettes(left, right, { color: true });
    expect(colored.text).toContain("\u001b[31m");
    expect(colored.text).toContain("\u001b[32m");
  });
});

function cassetteOf(drafts: readonly InteractionDraft[]): Cassette {
  return drafts.reduce((cassette, draft) => recordInteraction(cassette, draft), createCassette("hybrid"));
}

function llmTool(
  thought: string,
  extra: { model?: string; usage?: Record<string, number> } = {},
): InteractionDraft {
  return {
    kind: "llm",
    provider: "openai",
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      body: { model: extra.model ?? "gpt-4o-mini" },
    },
    response: {
      status: 200,
      headers: {},
      body: {
        choices: [
          {
            message: {
              tool_calls: [{ function: { name: "sequentialthinking", arguments: JSON.stringify({ thought }) } }],
            },
          },
        ],
        ...(extra.usage !== undefined ? { usage: extra.usage } : {}),
      },
    },
    timing: { offsetMs: 0, durationMs: 1 },
  };
}

function llmText(text: string): InteractionDraft {
  return {
    kind: "llm",
    provider: "anthropic",
    request: { method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: {} },
    response: { status: 200, headers: {}, body: { content: [{ type: "text", text }] } },
    timing: { offsetMs: 0, durationMs: 1 },
  };
}

function mcpTool(thought: string): InteractionDraft {
  return mcpArgs("sequentialthinking", { thought });
}

function mcpArgs(name: string, args: unknown): InteractionDraft {
  return {
    kind: "mcp",
    transport: "stdio",
    session: { id: "mcp-1" },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    response: { jsonrpc: "2.0", id: 1, result: {} },
    timing: { offsetMs: 0, durationMs: 1 },
  };
}

function toolsList(): InteractionDraft {
  return {
    kind: "mcp",
    transport: "stdio",
    session: { id: "mcp-1" },
    direction: "client-to-server",
    message: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    response: {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          { name: "read_file", annotations: { readOnlyHint: true } },
          { name: "stat_file", annotations: { readOnlyHint: true } },
          { name: "write_file", annotations: { readOnlyHint: false } },
        ],
      },
    },
    timing: { offsetMs: 0, durationMs: 1 },
  };
}
