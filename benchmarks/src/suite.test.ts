import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { runSuite } from "./run.js";

const nodeMajor = Number(process.versions.node.split(".")[0] ?? "0");

describe.skipIf(nodeMajor < 22)("fake benchmark suite", () => {
  it("records the MCP agents and replays them offline", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-bench-"));
    const reports = await runSuite({
      mode: "fake",
      cassetteDir: path.join(dir, "cassettes"),
      resultsFile: path.join(dir, "results.json"),
      model: "claude-haiku-4-5",
    });
    expect(reports.map((report) => report.id)).toEqual([
      "filesystem-sdk",
      "memory-ai",
      "everything-langchain",
      "http-memory",
      "sequential-sdk",
      "openai-filesystem",
    ]);
    for (const report of reports) {
      expect(report.error, report.id).toBeUndefined();
      expect(report.strictExact, report.id).toBe(true);
      expect(report.hybridExact, report.id).toBe(true);
      expect(report.toolCalls, report.id).toBeGreaterThan(0);
    }
  }, 300_000);
});
