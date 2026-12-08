import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { McpProxyError, startMcpProxy } from "./index.js";

describe("startMcpProxy", () => {
  it("rejects record mode without a server command or upstream", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cassette-mcp-"));
    await expect(
      startMcpProxy({
        cassettePath: join(dir, "run.cassette.json"),
        mode: "record",
        transport: "stdio",
      }),
    ).rejects.toThrow(McpProxyError);
    const http = await startMcpProxy({
      cassettePath: join(dir, "http.cassette.json"),
      mode: "record",
      transport: "streamable-http",
      listen: { host: "127.0.0.1", port: 0 },
    });
    const response = await fetch(http.url ?? "", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("requires upstream");
    await http.stop();
  });
});
