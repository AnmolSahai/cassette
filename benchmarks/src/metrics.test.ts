import { createCassette, recordInteraction, type Cassette } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { metricsFromCassette } from "./metrics.js";
import { estimateUsd } from "./prices.js";

describe("benchmark metrics", () => {
  it("sums Anthropic usage, tool calls, and upstream time", () => {
    const metrics = metricsFromCassette(sample(), "claude-haiku-4-5");
    expect(metrics.llmCalls).toBe(1);
    expect(metrics.toolCalls).toBe(1);
    expect(metrics.inputTokens).toBe(100);
    expect(metrics.outputTokens).toBe(20);
    expect(metrics.cacheReadTokens).toBe(50);
    expect(metrics.cacheWriteTokens).toBe(10);
    expect(metrics.recordedUpstreamMs).toBe(415);
    expect(metrics.priceKnown).toBe(true);
    expect(metrics.estimatedUsd).toBe(
      estimateUsd(
        { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 },
        metrics.price,
      ),
    );
    expect(metrics.estimatedUsd).toBe(0.000218);
  });

  it("marks an unknown model so the dollar figure is not quoted as that model's price", () => {
    const metrics = metricsFromCassette(sample(), "claude-unknown");
    expect(metrics.priceKnown).toBe(false);
  });

  it("reads OpenAI chat usage, cached prompt tokens, and a streamed response.completed usage", () => {
    const metrics = metricsFromCassette(openaiSample(), "gpt-4o-mini");
    expect(metrics.priceKnown).toBe(true);
    expect(metrics.inputTokens).toBe(70);
    expect(metrics.outputTokens).toBe(9);
    expect(metrics.cacheReadTokens).toBe(42);
    expect(metrics.estimatedUsd).toBe(
      estimateUsd(
        { inputTokens: 70, outputTokens: 9, cacheReadTokens: 42, cacheWriteTokens: 0 },
        metrics.price,
      ),
    );
  });
});

function openaiSample(): Cassette {
  let cassette = createCassette("openai");
  cassette = recordInteraction(cassette, {
    kind: "llm",
    provider: "openai",
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      body: { messages: [] },
    },
    response: {
      status: 200,
      headers: {},
      body: {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 8,
          prompt_tokens_details: { cached_tokens: 40 },
        },
      },
    },
    timing: { offsetMs: 0, durationMs: 20 },
  });
  cassette = recordInteraction(cassette, {
    kind: "llm",
    provider: "openai",
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/responses",
      headers: {},
      body: { input: "hi" },
    },
    response: {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: [
        'data: {"type":"response.created","response":{"usage":{"input_tokens":1,"output_tokens":0}}}',
        "",
        'event: response.completed',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":1,"input_tokens_details":{"cached_tokens":2}}}}',
        "",
        "data: [DONE]",
        "",
      ].join("\n"),
    },
    timing: { offsetMs: 20, durationMs: 30 },
  });
  return cassette;
}

function sample(): Cassette {
  let cassette = createCassette("sample");
  cassette = recordInteraction(cassette, {
    kind: "llm",
    provider: "anthropic",
    request: {
      method: "POST",
      url: "https://api.anthropic.com/v1/messages",
      headers: {},
      body: { messages: [] },
    },
    response: {
      status: 200,
      headers: {},
      body: {
        content: [{ type: "tool_use", name: "echo", input: { message: "hi" } }],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 10,
        },
      },
    },
    timing: { offsetMs: 0, durationMs: 400 },
  });
  cassette = recordInteraction(cassette, {
    kind: "mcp",
    transport: "stdio",
    session: { id: "mcp-1" },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: { message: "hi" } },
    },
    response: { jsonrpc: "2.0", id: 1, result: {} },
    timing: { offsetMs: 400, durationMs: 15 },
  });
  return cassette;
}
