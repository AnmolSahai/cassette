import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "agent-cassette";
import { afterEach, describe, expect, it } from "vitest";

const recover = fileURLToPath(new URL("./recover.ts", import.meta.url));
const writer = fileURLToPath(new URL("./write-server.mjs", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("write_file fault recovery", () => {
  it("retries when write_file returns EACCES and strict replay still passes", async () => {
    const dir = await tempDir();
    const config = path.join(dir, "mcp.json");
    const log = path.join(dir, "spawned.log");
    const cassette = path.join(dir, "write.cassette.json");
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          write: {
            command: process.execPath,
            args: [writer],
            env: { CASSETTE_SPAWN_LOG: log },
          },
        },
      }),
    );

    const recorded = await runCli([
      "record",
      "--cwd",
      dir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--",
      process.execPath,
      "--import",
      tsx,
      recover,
    ]);
    expect(recorded.exitCode, recorded.stderr).toBe(0);
    expect(recorded.stdout.trim()).toBe("wrote notes.txt");
    const spawned = await readFile(log, "utf8");
    expect(spawned.trim()).toBe("write");

    const replay = await runCli([
      "replay",
      "--cwd",
      dir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--fault",
      "tool:write_file=error:EACCES",
      "--",
      process.execPath,
      "--import",
      tsx,
      recover,
    ]);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout.trim()).toBe("recovered: write_file denied (EACCES)");
    expect(replay.stderr).toContain("FAULTS");
    expect(replay.stderr).toContain("tool write_file call 1: error EACCES");
    expect(replay.stderr).toContain("tool write_file call 2: error EACCES");
    expect(replay.stderr).not.toContain("CASSETTE DIVERGED");
    expect(await readFile(log, "utf8")).toBe(spawned);
  }, 60_000);
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cassette-recover-"));
  directories.push(dir);
  return dir;
}
