import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCassette } from "agent-cassette-core";
import { runCli } from "agent-cassette";
import { afterEach, describe, expect, it } from "vitest";

const exampleDir = fileURLToPath(new URL(".", import.meta.url));
const agent = fileURLToPath(new URL("./agent.ts", import.meta.url));
const config = fileURLToPath(new URL("./mcp.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const directories: string[] = [];

afterEach(async () => {
  delete process.env["CASSETTE_SPAWN_LOG"];
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("filesystem, memory, and everything", () => {
  it("records all three and replays with the servers stopped", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-three-"));
    directories.push(dir);
    const log = path.join(dir, "spawned.log");
    const cassette = path.join(dir, "three.cassette.json");
    await writeFile(log, "");
    process.env["CASSETTE_SPAWN_LOG"] = log;

    const recorded = await runCli([
      "record",
      "--cwd",
      exampleDir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--",
      process.execPath,
      "--import",
      tsx,
      agent,
    ]);
    expect(recorded.exitCode, `${recorded.stderr}\n${recorded.stdout}`).toBe(0);
    expect(recorded.stdout).toContain("filesystem alpha");
    expect(recorded.stdout).toContain("memory Ada");
    expect(recorded.stdout).toContain("everything Echo: cassette");
    const spawned = (await readFile(log, "utf8")).trim().split("\n").filter((line) => line.length > 0).sort();
    expect(spawned).toEqual(["everything", "filesystem", "memory"]);
    const saved = await readCassette(cassette);
    const sessions = [...new Set(saved.interactions.filter((frame) => frame.kind === "mcp").map((frame) => frame.session.id))];
    expect(sessions).toEqual(["filesystem", "memory", "everything"]);

    const replay = await runCli([
      "replay",
      "--cwd",
      exampleDir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--",
      process.execPath,
      "--import",
      tsx,
      agent,
    ]);
    expect(replay.exitCode, `${replay.stderr}\n${replay.stdout}`).toBe(0);
    expect(replay.stdout).toBe(recorded.stdout);
    const after = (await readFile(log, "utf8")).trim().split("\n").filter((line) => line.length > 0).sort();
    expect(after).toEqual(spawned);
  }, 120_000);
});
