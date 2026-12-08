import { describe, expect, it } from "vitest";

import { startLlmProxy } from "./index.js";

describe("cassette-llm-proxy", () => {
  it("is a stub until the proxy phase", async () => {
    await expect(
      startLlmProxy({
        cassettePath: "run.cassette.json",
        mode: "replay-hybrid",
        listen: { host: "127.0.0.1", port: 4010 },
      }),
    ).rejects.toThrow(/cassette-llm-proxy is not implemented/);
  });
});
