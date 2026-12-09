import type { InteractionDraft } from "./drafts.js";
import { createCassette, recordInteraction } from "./record.js";
import type { Cassette, HttpRequest } from "./schema.js";

export const timing = { offsetMs: 0, durationMs: 5 };

export const OPENAI_KEY = "sk-test-abcdefghijklmnopqrstuv";

export function httpRequest(overrides: Partial<HttpRequest> = {}): HttpRequest {
  return {
    method: "POST",
    url: "https://api.openai.com/v1/chat/completions",
    headers: { "content-type": "application/json" },
    ...overrides,
  };
}

export function mcpDraft(
  overrides: Partial<Extract<InteractionDraft, { kind: "mcp" }>> = {},
): Extract<InteractionDraft, { kind: "mcp" }> {
  return {
    kind: "mcp",
    transport: "stdio",
    session: { id: "sess", protocolVersion: "2025-06-18" },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: "notes.txt" } },
    },
    response: {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "hello" }] },
    },
    timing,
    ...overrides,
  };
}

export function llmDraft(
  overrides: Partial<Extract<InteractionDraft, { kind: "llm" }>> = {},
): Extract<InteractionDraft, { kind: "llm" }> {
  return {
    kind: "llm",
    provider: "openai",
    request: httpRequest({
      headers: {
        authorization: `Bearer ${OPENAI_KEY}`,
        "content-type": "application/json",
      },
      body: {
        messages: [{ role: "user", content: "Read notes.txt" }],
        model: "gpt-4o-mini",
      },
    }),
    response: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: { id: "chatcmpl-example", choices: [] },
    },
    timing: { offsetMs: 4, durationMs: 320 },
    ...overrides,
  };
}

export function recordAll(name: string, drafts: readonly InteractionDraft[]): Cassette {
  return drafts.reduce((cassette, draft) => recordInteraction(cassette, draft), createCassette(name));
}

/** The cassette embedded in docs/cassette-format.md. Keep that example in sync. */
export function documentedExample(): Cassette {
  let cassette = createCassette("read-file", {
    meta: {
      description: "Example cassette",
      generator: "agent-cassette-core@0.1.0",
    },
  });
  cassette = recordInteraction(cassette, llmDraft({
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {
        Authorization: `Bearer ${OPENAI_KEY}`,
        "Content-Type": "application/json",
      },
      body: {
        messages: [{ content: "Read notes.txt", role: "user" }],
        model: "gpt-4o-mini",
        temperature: 0,
        tools: [{ function: { name: "read_file" }, type: "function" }],
      },
    },
    response: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant" } }],
        id: "chatcmpl-example",
      },
    },
    timing: { offsetMs: 4, durationMs: 320 },
  }));
  cassette = recordInteraction(cassette, mcpDraft({
    session: { id: "mcp-1", protocolVersion: "2025-06-18" },
    timing: { offsetMs: 330, durationMs: 6 },
  }));
  return cassette;
}
