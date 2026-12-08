import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CassetteJournal } from "./journal.js";
import { readCassette } from "./io.js";
import { createCassette } from "./record.js";
import { llmDraft, mcpDraft } from "./test-helpers.js";

describe("CassetteJournal", () => {
  it("keeps LLM and MCP frames in one file, in append order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cassette-journal-"));
    const path = join(dir, "run.cassette.json");
    const journal = await CassetteJournal.create({
      cassette: createCassette("shared", { meta: { generator: "test" } }),
      path,
    });
    await journal.append(llmDraft());
    await journal.append(mcpDraft());
    const stored = await readCassette(path);
    expect(stored.meta?.["generator"]).toBe("test");
    expect(stored.interactions.map((frame) => frame.kind)).toEqual(["llm", "mcp"]);
    expect(stored.interactions.map((frame) => frame.seq)).toEqual([0, 1]);
    expect(JSON.stringify(stored)).not.toContain("sk-test-abcdefghijklmnopqrstuv");
    expect(JSON.stringify(stored)).toContain("[REDACTED]");
  });

  it("does not drop frames when two processes append to the same file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cassette-journal-shared-"));
    const path = join(dir, "run.cassette.json");
    const first = await CassetteJournal.create({
      cassette: createCassette("shared"),
      path,
      sharedFile: true,
    });
    const second = await CassetteJournal.create({
      cassette: createCassette("other"),
      path,
      sharedFile: true,
    });
    await Promise.all([first.append(llmDraft()), second.append(mcpDraft())]);
    const stored = await readCassette(path);
    expect(stored.name).toBe("shared");
    expect(stored.interactions).toHaveLength(2);
    expect(new Set(stored.interactions.map((frame) => frame.kind))).toEqual(new Set(["llm", "mcp"]));
    expect(stored.interactions.map((frame) => frame.seq)).toEqual([0, 1]);
    const reloaded = await first.reload();
    expect(reloaded.interactions).toHaveLength(2);
  });
});
