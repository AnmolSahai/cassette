/** Failure while framing, forwarding, or serving an MCP session. Cassette mismatches stay `CassetteMismatchError`. */
export class McpProxyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "McpProxyError";
  }
}
