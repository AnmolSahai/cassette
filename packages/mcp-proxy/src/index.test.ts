import { describe, expect, it } from "vitest";

import { startMcpProxy } from "./index.js";

describe("cassette-mcp-proxy", () => {
  it("is a stub until the proxy phase", async () => {
    await expect(
      startMcpProxy({
        cassettePath: "run.cassette.json",
        mode: "record",
        transport: "stdio",
        command: "server",
      }),
    ).rejects.toThrow(/cassette-mcp-proxy is not implemented/);
  });
});
