import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runCli } from "agent-cassette";
import { expect, test } from "vitest";

const exampleDir = fileURLToPath(new URL(".", import.meta.url));
const recover = fileURLToPath(new URL("./recover.ts", import.meta.url));
const config = fileURLToPath(new URL("./mcp.json", import.meta.url));
const cassette = fileURLToPath(new URL("./cassettes/write-recover.cassette.json", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");

test("write_file EACCES is replayed and the agent recovers", async () => {
  if (!existsSync(cassette)) {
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
      recover,
    ]);
    expect(recorded.exitCode, `${recorded.stderr}\n${recorded.stdout}`).toBe(0);
    expect(recorded.stdout.trim()).toBe("wrote out/note.txt");
  }
  const replay = await runCli([
    "replay",
    "--cwd",
    exampleDir,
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
  expect(replay.exitCode, `${replay.stderr}\n${replay.stdout}`).toBe(0);
  expect(replay.stdout.trim()).toBe("recovered: write_file denied (EACCES)");
  expect(replay.stderr).toContain("FAULTS");
  expect(replay.stderr).toContain("tool write_file call 1: error EACCES");
  expect(replay.stderr).toContain("tool write_file call 2: error EACCES");
  expect(replay.stderr).not.toContain("CASSETTE DIVERGED");
}, 60_000);
