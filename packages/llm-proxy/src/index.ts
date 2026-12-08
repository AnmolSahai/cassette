import type { CassetteMode } from "cassette-core";

/**
 * OpenAI and Anthropic HTTP proxy.
 *
 * Owns the listen socket, provider detection, SSE assembly, and upstream forwarding.
 * Pass the raw request to `recordInteraction` / `assertMatch`. Core normalizes,
 * redacts, and hashes. Do not pre-strip auth headers and do not parse OpenAI
 * tool-call `arguments` strings into objects; those strings are part of the body hash.
 * Put the assembled SSE body on `response.body` and chunk times on
 * `timing.streamChunkOffsetsMs`.
 */
export interface LlmProxyOptions {
  cassettePath: string;
  mode: CassetteMode;
  listen: { host: string; port: number };
  upstreams?: {
    openai?: string;
    anthropic?: string;
  };
}

export async function startLlmProxy(options: LlmProxyOptions): Promise<never> {
  void options;
  throw new Error("cassette-llm-proxy is not implemented. Phase 1 provides cassette-core only.");
}
