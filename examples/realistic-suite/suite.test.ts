import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readCassette } from "agent-cassette-core";
import { diffCassettes, trajectoryOf } from "agent-cassette";
import { withCassette } from "agent-cassette-vitest";
import { expect, test } from "vitest";

import { runTask } from "./agent.js";
import { hasParallelToolUse, mcpToolCallCount, sessionIds } from "./inspect.js";
import { SERVER_NAMES, tasks } from "./tasks.js";

const cassetteDir = fileURLToPath(new URL("./cassettes", import.meta.url));
const mcpConfig = fileURLToPath(new URL("./mcp.json", import.meta.url));

function cassettePath(id: string): string {
  return fileURLToPath(new URL(`./cassettes/${id}.cassette.json`, import.meta.url));
}

test("the suite uses both providers and three MCP servers", async () => {
  expect(tasks).toHaveLength(10);
  const providers = new Set(tasks.map((task) => task.provider));
  expect(providers).toEqual(new Set(["anthropic", "openai"]));
  expect(tasks.filter((task) => task.provider === "anthropic").length).toBeGreaterThan(0);
  expect(tasks.filter((task) => task.provider === "openai").length).toBeGreaterThan(0);
  for (const task of tasks) {
    expect(task.tools.length).toBeGreaterThan(0);
    expect(task.model).toBe(task.provider === "anthropic" ? "claude-haiku-4-5" : "gpt-4o-mini");
  }
  expect(tasks.some((task) => task.minToolCalls >= 8)).toBe(true);
  expect(new Set(tasks.map((task) => task.id)).size).toBe(tasks.length);
  const config: unknown = JSON.parse(await readFile(mcpConfig, "utf8"));
  expect(isRecord(config) && isRecord(config["mcpServers"]) ? Object.keys(config["mcpServers"]).sort() : []).toEqual(
    [...SERVER_NAMES].sort(),
  );
});

for (const task of tasks) {
  test.skipIf(!existsSync(cassettePath(task.id)))(
    task.title,
    async () => {
      const started = performance.now();
      const result = await withCassette(task.id, () => runTask(task), {
        dir: cassetteDir,
        mcpConfig,
        description: task.title,
      });
      const replayMs = Math.round(performance.now() - started);
      const line = JSON.stringify({ id: task.id, replayMs });
      console.log(`REALISTIC ${line}`);
      const timingFile = process.env["REALISTIC_TIMING_FILE"];
      if (timingFile !== undefined && timingFile.length > 0) {
        await appendFile(timingFile, `${line}\n`);
      }
      const cassette = await readCassette(cassettePath(task.id));
      expect(result.answer).toBe(trajectoryOf(cassette).finalState);
      expect(result.answer).toContain("FINAL");
      expect(mcpToolCallCount(cassette)).toBeGreaterThanOrEqual(task.minToolCalls);
    },
    30_000,
  );
}

test.skipIf(tasks.some((task) => !existsSync(cassettePath(task.id))))("a recorded run called tools in parallel", async () => {
  const flags = await Promise.all(tasks.map(async (task) => hasParallelToolUse(await readCassette(cassettePath(task.id)))));
  expect(flags.some(Boolean)).toBe(true);
});

test.skipIf(!existsSync(cassettePath("triage-login")))("the long run talks to filesystem, memory, and everything", async () => {
  const cassette = await readCassette(cassettePath("triage-login"));
  expect([...sessionIds(cassette)].sort()).toEqual([...SERVER_NAMES].sort());
  expect(mcpToolCallCount(cassette)).toBeGreaterThanOrEqual(8);
  expect(mcpToolCallCount(cassette)).toBeLessThanOrEqual(15);
});

test.skipIf(!existsSync(cassettePath("priority-sum")) || !existsSync(cassettePath("priority-sum-revised")))(
  "a prompt change diverges",
  async () => {
    const diff = diffCassettes(
      await readCassette(cassettePath("priority-sum")),
      await readCassette(cassettePath("priority-sum-revised")),
    );
    expect(diff.same).toBe(false);
    expect(diff.text).toContain("tool trajectory");
  },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
