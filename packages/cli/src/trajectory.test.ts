import { createCassette, recordInteraction, type Cassette, type InteractionDraft } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { diffTrajectories, trajectoryOf } from "./trajectory.js";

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
  });
});

function cassetteOf(drafts: readonly InteractionDraft[]): Cassette {
  return drafts.reduce((cassette, draft) => recordInteraction(cassette, draft), createCassette("hybrid"));
}

function llmTool(thought: string): InteractionDraft {
  return {
    kind: "llm",
    provider: "anthropic",
    request: { method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: {} },
    response: {
      status: 200,
      headers: {},
      body: {
        content: [{ type: "tool_use", name: "sequentialthinking", input: { thought } }],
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
  return {
    kind: "mcp",
    transport: "stdio",
    session: { id: "mcp-1" },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sequentialthinking", arguments: { thought } },
    },
    response: { jsonrpc: "2.0", id: 1, result: {} },
    timing: { offsetMs: 0, durationMs: 1 },
  };
}
