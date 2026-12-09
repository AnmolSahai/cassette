import { readCassette, type Cassette, type Interaction } from "agent-cassette-core";

import { estimateUsd, priceForModel, type TokenCounts, type TokenPrice } from "./prices.js";

export interface CassetteMetrics extends TokenCounts {
  toolCalls: number;
  llmCalls: number;
  recordedUpstreamMs: number;
  estimatedUsd: number;
  priceKnown: boolean;
  price: TokenPrice;
}

export async function metricsFromFile(file: string, model: string): Promise<CassetteMetrics> {
  return metricsFromCassette(await readCassette(file), model);
}

export function metricsFromCassette(cassette: Cassette, model: string): CassetteMetrics {
  const tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let toolCalls = 0;
  let llmCalls = 0;
  let recordedUpstreamMs = 0;
  for (const interaction of cassette.interactions) {
    recordedUpstreamMs += interaction.timing.durationMs;
    if (interaction.kind === "llm") {
      llmCalls += 1;
      addUsage(tokens, usageOf(interaction));
      continue;
    }
    if (interaction.kind === "mcp" && interaction.direction === "client-to-server" && interaction.message.method === "tools/call") {
      toolCalls += 1;
    }
  }
  const priced = priceForModel(model);
  return {
    ...tokens,
    toolCalls,
    llmCalls,
    recordedUpstreamMs,
    estimatedUsd: estimateUsd(tokens, priced.price),
    priceKnown: priced.known,
    price: priced.price,
  };
}

function usageOf(interaction: Interaction): Partial<TokenCounts> {
  if (interaction.kind !== "llm" || interaction.response?.body === undefined || interaction.response.body === null) {
    return {};
  }
  const body = interaction.response.body;
  if (typeof body === "string") {
    return usageFromSse(body);
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  const usage = usageRecord(body);
  return usage === undefined ? {} : tokensFromUsage(usage);
}

/**
 * OpenAI chat usage is `prompt_tokens` / `completion_tokens`. Responses and Anthropic
 * use `input_tokens` / `output_tokens`. OpenAI's prompt total includes cached tokens;
 * Anthropic's input total does not. Streaming bodies keep the last usage object, which
 * is the completed total (`response.completed`, or the chat usage chunk before `[DONE]`).
 */
function tokensFromUsage(usage: Record<string, unknown>): Partial<TokenCounts> {
  if ("prompt_tokens" in usage || "completion_tokens" in usage) {
    const cached = nestedNumber(usage, "prompt_tokens_details", "cached_tokens");
    return {
      inputTokens: Math.max(0, numberField(usage, "prompt_tokens") - cached),
      outputTokens: numberField(usage, "completion_tokens"),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
  }
  const cached = nestedNumber(usage, "input_tokens_details", "cached_tokens");
  if (cached > 0) {
    return {
      inputTokens: Math.max(0, numberField(usage, "input_tokens") - cached),
      outputTokens: numberField(usage, "output_tokens"),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
    };
  }
  return {
    inputTokens: numberField(usage, "input_tokens"),
    outputTokens: numberField(usage, "output_tokens"),
    cacheReadTokens: numberField(usage, "cache_read_input_tokens"),
    cacheWriteTokens: numberField(usage, "cache_creation_input_tokens"),
  };
}

function usageFromSse(payload: string): Partial<TokenCounts> {
  let found: Partial<TokenCounts> | undefined;
  for (const event of payload.split(/\r?\n\r?\n/)) {
    for (const line of event.split(/\r?\n/)) {
      if (!line.startsWith("data:")) {
        continue;
      }
      const data = line.slice("data:".length).trim();
      if (data.length === 0 || data === "[DONE]") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch {
        continue;
      }
      const usage = usageRecord(parsed);
      if (usage !== undefined) {
        found = tokensFromUsage(usage);
      }
    }
  }
  return found ?? {};
}

function usageRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (isRecord(value["usage"])) {
    return value["usage"];
  }
  const response = value["response"];
  if (isRecord(response) && isRecord(response["usage"])) {
    return response["usage"];
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addUsage(target: TokenCounts, extra: Partial<TokenCounts>): void {
  target.inputTokens += extra.inputTokens ?? 0;
  target.outputTokens += extra.outputTokens ?? 0;
  target.cacheReadTokens += extra.cacheReadTokens ?? 0;
  target.cacheWriteTokens += extra.cacheWriteTokens ?? 0;
}

function numberField(record: object, key: string): number {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nestedNumber(record: object, key: string, child: string): number {
  const value = (record as Record<string, unknown>)[key];
  if (!isRecord(value)) {
    return 0;
  }
  return numberField(value, child);
}
