import type { CassetteMode } from "cassette-core";

/**
 * STDIO and Streamable HTTP MCP proxy.
 *
 * Owns wire framing, process spawn, the listen socket, and MCP session lifecycle.
 * The cassette stores parsed JSON-RPC messages, not STDIO bytes or HTTP chunks.
 * Record those messages with `recordInteraction` and serve them with `assertMatch`.
 * Match against the cassette's `session.id`. A live Mcp-Session-Id is a different
 * value and will not hit recorded frames. The HTTP envelope is stored for
 * streamable-http and is not part of the match hash, so the listen port can change.
 */
export interface McpProxyOptions {
  cassettePath: string;
  mode: CassetteMode;
  transport: "stdio" | "streamable-http";
  command?: string;
  args?: readonly string[];
  listen?: { host: string; port: number };
}

export async function startMcpProxy(options: McpProxyOptions): Promise<never> {
  void options;
  throw new Error("cassette-mcp-proxy is not implemented. Phase 1 provides cassette-core only.");
}
