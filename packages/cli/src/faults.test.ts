import { describe, expect, it } from "vitest";

import { formatFaultReport, parseFaultSpecs } from "./faults.js";

describe("fault specs", () => {
  it("parses tool and llm faults, including server scope and occurrence", () => {
    const parsed = parseFaultSpecs([
      "tool:write_file=error:EACCES",
      "tool:write_file@2=timeout:40",
      "server:filesystem:tool:write_file=ratelimit",
      "tool:read_file=latency:15",
      "tool:write_file=error:-32602",
      "llm=error:529|overloaded",
      "llm@3=ratelimit",
    ]);
    expect(parsed.tools).toEqual([
      { tool: "write_file", action: "error", error: "EACCES" },
      { tool: "write_file", action: "timeout", ms: 40, occurrence: 2 },
      { tool: "write_file", action: "ratelimit", server: "filesystem" },
      { tool: "read_file", action: "latency", ms: 15 },
      { tool: "write_file", action: "error", error: "-32602" },
    ]);
    expect(parsed.llm).toEqual([
      { action: "error", status: 529, errorType: "overloaded" },
      { action: "ratelimit", occurrence: 3 },
    ]);
  });

  it("rejects a spec the proxy could not apply", () => {
    expect(() => parseFaultSpecs(["tool:write_file=explode"])).toThrow(/action/);
    expect(() => parseFaultSpecs(["llm=error:nope"])).toThrow(/Invalid fault/);
  });

  it("formats the replay summary", () => {
    const text = formatFaultReport(
      [
        { scope: "tool", server: "filesystem", name: "write_file", occurrence: 1, action: "error", detail: "EACCES" },
        { scope: "llm", name: "llm", occurrence: 1, action: "error", detail: "529 overloaded" },
      ],
      { configured: 2, recovery: true, mode: "replay-strict" },
    );
    expect(text).toContain("filesystem tool write_file call 1: error EACCES");
    expect(text).toContain("llm call 1: error 529 overloaded");
    expect(text).toContain("did not fail on the recovery path");
  });
});
