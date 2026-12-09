import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCassette } from "agent-cassette-core";
import { openSession, pushProcessEnv, recordedUpstreamMs } from "agent-cassette";

import { runAgent } from "./agent.js";
import { startNotesFixtures } from "./fixtures.js";

const delayMs = 300;
const committed = fileURLToPath(new URL("./cassettes/read-notes.cassette.json", import.meta.url));
const write = process.argv.includes("--write");
const cassettePath = write ? committed : path.join(await mkdtemp(path.join(tmpdir(), "notes-demo-")), "read-notes.cassette.json");

const fixtures = await startNotesFixtures({ delayMs });
try {
  const liveStarted = Date.now();
  await runOnce({
    mode: "record",
    cassettePath,
    openaiUpstream: fixtures.llmBaseUrl,
    mcpUpstream: fixtures.mcpUrl,
    description: "Notes agent reads notes.txt through an MCP tool.",
  });
  const liveMs = Date.now() - liveStarted;
  const cassette = await readCassette(cassettePath);
  const replayStarted = Date.now();
  const replay = await runOnce({ mode: "replay-strict", cassettePath });
  const replayMs = Date.now() - replayStarted;
  process.stdout.write(
    [
      `answer: ${replay.answer}`,
      `recorded upstream: ${recordedUpstreamMs(cassette)}ms`,
      `live wall clock: ${liveMs}ms`,
      `replay wall clock: ${replayMs}ms`,
      write ? `wrote ${cassettePath}` : "pass --write to refresh examples/notes-agent/cassettes/read-notes.cassette.json",
      "",
    ].join("\n"),
  );
} finally {
  await fixtures.close();
  if (!write) {
    await rm(path.dirname(cassettePath), { recursive: true, force: true });
  }
}

async function runOnce(options: {
  mode: "record" | "replay-strict";
  cassettePath: string;
  openaiUpstream?: string;
  mcpUpstream?: string;
  description?: string;
}): Promise<{ answer: string }> {
  const session = await openSession(options);
  const restore = pushProcessEnv(session.env);
  try {
    const result = await runAgent();
    const report = await session.close(0, { write: options.mode === "record", allowEmpty: true });
    if (report.exitCode !== 0) {
      throw new Error(report.stderr);
    }
    return result;
  } finally {
    restore();
    await session.close(0, { write: false });
  }
}
