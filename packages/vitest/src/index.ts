import type { CassetteMode, RedactionRule } from "cassette-core";

/**
 * Vitest adapter for replay-strict and replay-hybrid.
 *
 * Owns test hooks and which cassette file loads. Call `assertIntegrity` before
 * replay. replay-strict uses `assertMatch` with mode `strict`. replay-hybrid
 * strict-matches MCP sessions and lets LLM sessions go to the network. That
 * split is safe only because chain hashes are per session id, not global.
 * Pass the same redaction rules to record and match.
 */
export interface CassetteVitestOptions {
  cassetteDir: string;
  mode: CassetteMode;
  rules?: readonly RedactionRule[];
}

export function cassette(options: CassetteVitestOptions): never {
  void options;
  throw new Error("cassette-vitest is not implemented. Phase 1 provides cassette-core only.");
}
