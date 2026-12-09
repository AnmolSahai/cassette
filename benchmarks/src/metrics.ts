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
  if (typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  const usage = (body as Record<string, unknown>)["usage"];
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) {
    return {};
  }
  return {
    inputTokens: numberField(usage, "input_tokens"),
    outputTokens: numberField(usage, "output_tokens"),
    cacheReadTokens: numberField(usage, "cache_read_input_tokens"),
    cacheWriteTokens: numberField(usage, "cache_creation_input_tokens"),
  };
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
