/**
 * USD per million tokens. Haiku 4.5 and Haiku 5.5 rates are Anthropic's
 * published list prices (input, output, cache read, 5-minute cache write).
 * https://platform.claude.com/docs/en/about-claude/pricing
 */
export interface TokenPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
}

const HAIKU_45: TokenPrice = {
  inputPerMillion: 1,
  outputPerMillion: 5,
  cacheReadPerMillion: 0.1,
  cacheWritePerMillion: 1.25,
};

const HAIKU_35: TokenPrice = {
  inputPerMillion: 0.8,
  outputPerMillion: 4,
  cacheReadPerMillion: 0.08,
  cacheWritePerMillion: 1,
};

const HAIKU_55: TokenPrice = {
  inputPerMillion: 0.1,
  outputPerMillion: 0.5,
  cacheReadPerMillion: 0.01,
  cacheWritePerMillion: 0.125,
};

/** https://developers.openai.com/api/docs/pricing — standard tier, per 1M tokens. */
const GPT_4O_MINI: TokenPrice = {
  inputPerMillion: 0.15,
  outputPerMillion: 0.6,
  cacheReadPerMillion: 0.075,
  cacheWritePerMillion: 0,
};

const GPT_41_MINI: TokenPrice = {
  inputPerMillion: 0.4,
  outputPerMillion: 1.6,
  cacheReadPerMillion: 0.1,
  cacheWritePerMillion: 0,
};

const PRICES: Record<string, TokenPrice> = {
  "claude-haiku-4-5": HAIKU_45,
  "claude-haiku-4-5-20251001": HAIKU_45,
  "claude-3-5-haiku-latest": HAIKU_35,
  "claude-3-5-haiku-20241022": HAIKU_35,
  "claude-haiku-5-5": HAIKU_55,
  "gpt-4o-mini": GPT_4O_MINI,
  "gpt-4o-mini-2024-07-18": GPT_4O_MINI,
  "gpt-4.1-mini": GPT_41_MINI,
  "gpt-4.1-mini-2025-04-14": GPT_41_MINI,
};

export function priceForModel(model: string): { price: TokenPrice; known: boolean } {
  const price = PRICES[model];
  if (price !== undefined) {
    return { price, known: true };
  }
  return { price: HAIKU_45, known: false };
}

export function estimateUsd(tokens: TokenCounts, price: TokenPrice): number {
  const usd =
    (tokens.inputTokens * price.inputPerMillion +
      tokens.outputTokens * price.outputPerMillion +
      tokens.cacheReadTokens * price.cacheReadPerMillion +
      tokens.cacheWriteTokens * price.cacheWritePerMillion) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}
