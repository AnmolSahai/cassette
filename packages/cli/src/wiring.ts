import type { LlmProxyOptions } from "cassette-llm-proxy";
import type { McpProxyOptions } from "cassette-mcp-proxy";

import { startFakeLlmProxy } from "./llm-fake.js";
import { startFakeMcpProxy } from "./mcp-fake.js";
import type { CassetteStore } from "./store.js";

export interface ProxyHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * The only place that starts the LLM and MCP proxies.
 *
 * `cassette-llm-proxy` (`startLlmProxy`) and `cassette-mcp-proxy` (`startMcpProxy`)
 * are still the Phase 1 stubs: both are typed `Promise<never>` and throw
 * "not implemented". Calling them aborts record and replay, so this module
 * starts in-process fakes that accept the same option objects.
 *
 * Rewire when those packages land:
 * 1. Replace `startFakeLlmProxy` / `startFakeMcpProxy` with `startLlmProxy` /
 *    `startMcpProxy`.
 * 2. Change those functions so they resolve to `{ url, port, close() }` instead
 *    of `Promise<never>`. The CLI has to shut the listen sockets down after the
 *    child exits.
 * 3. Keep one writer for the cassette. The fakes share `CassetteStore` so LLM
 *    and MCP frames stay in one file, in order. Two proxies that each rewrite
 *    `cassettePath` will clobber each other.
 * 4. Keep rewriting the LLM URL onto the upstream origin before `recordInteraction`
 *    / `assertMatch`. The hash includes the absolute URL, and the listen port
 *    changes every run. MCP streamable-http envelopes are not hashed; the
 *    session id still has to be the cassette id (`mcp-1` by default), not the
 *    live `Mcp-Session-Id`.
 * 5. Delete `llm-fake.ts` and `mcp-fake.ts`. They do not assemble SSE. Streamed
 *    LLM bodies belong to `cassette-llm-proxy`.
 */
export async function startWiredProxies(input: {
  llm: LlmProxyOptions;
  mcp: McpProxyOptions;
  store: CassetteStore;
}): Promise<{ llm: ProxyHandle; mcp: ProxyHandle }> {
  const llm = await startFakeLlmProxy(input.llm, input.store);
  try {
    const mcp = await startFakeMcpProxy(input.mcp, input.store);
    return { llm, mcp };
  } catch (error) {
    await llm.close();
    throw error;
  }
}
