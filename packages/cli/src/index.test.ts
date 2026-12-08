import { describe, expect, it } from "vitest";

import { CASSETTE_MODES, runCli } from "./index.js";

describe("cassette-cli", () => {
  it("prints a phase-1 help screen", () => {
    const result = runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("cassette record");
    expect(result.stdout).toContain("not implemented");
    expect(CASSETTE_MODES).toEqual(["record", "replay-strict", "replay-hybrid"]);
  });

  it("reports that record, replay, and unknown commands are not available", () => {
    expect(runCli(["record", "--", "node", "agent.js"]).stderr).toContain("not implemented");
    expect(runCli(["replay"]).exitCode).toBe(1);
    expect(runCli(["proxy", "--port", "4010"]).exitCode).toBe(1);
    expect(runCli(["nope"]).stderr).toContain("Unknown command");
  });
});
