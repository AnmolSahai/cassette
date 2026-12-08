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
    await expect(
      startMcpProxy({
        cassettePath: join(dir, "run.cassette.json"),
        mode: "record",
        transport: "streamable-http",
      }),
    ).rejects.toThrow(/requires upstream/);
  });
});
