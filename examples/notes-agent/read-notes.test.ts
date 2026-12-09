import { fileURLToPath } from "node:url";
import { readCassette } from "agent-cassette-core";
import { withCassette } from "agent-cassette-vitest";
import { expect, test } from "vitest";

import { runAgent } from "./agent.js";

test("replays the notes agent offline", async () => {
  const started = Date.now();
  const { answer } = await withCassette("read-notes", () => runAgent());
  const replayMs = Date.now() - started;
  const cassette = await readCassette(fileURLToPath(new URL("./cassettes/read-notes.cassette.json", import.meta.url)));
  const liveMs = cassette.interactions.reduce((sum, frame) => sum + frame.timing.durationMs, 0);
  console.log(`notes agent: recorded live ${liveMs}ms, replay ${replayMs}ms`);
  expect(answer).toBe("notes.txt says hello");
  expect(replayMs).toBeLessThan(liveMs);
  expect(replayMs).toBeLessThan(1000);
});
