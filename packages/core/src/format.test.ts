import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { InteractionDraft } from "./drafts.js";
import {
  CassetteFormatError,
  CassetteIntegrityError,
  createCassette,
  parseCassette,
  readCassette,
  recordInteraction,
  serializeCassette,
  verifyIntegrity,
  writeCassette,
} from "./index.js";
import { documentedExample, llmDraft, mcpDraft, timing } from "./test-helpers.js";

const formatDocPath = fileURLToPath(new URL("../../../docs/cassette-format.md", import.meta.url));

describe("cassette format", () => {
  it("matches the example in docs/cassette-format.md", () => {
    const doc = readFileSync(formatDocPath, "utf8");
    const fenced = /```json\n([\s\S]*?)```/.exec(doc);
    expect(fenced).not.toBeNull();
    const json = fenced?.[1] ?? "";
    const text = json.endsWith("\n") ? json : `${json}\n`;
    expect(text).toBe(serializeCassette(documentedExample()));
    expect(verifyIntegrity(parseCassette(text))).toEqual([]);
  });

  it("serializes an empty cassette with version first, stable keys, and a trailing newline", () => {
    expect(serializeCassette(createCassette("empty"))).toBe(`{
  "version": 1.1,
  "name": "empty",
  "interactions": []
}
`);
  });

  it("round-trips llm, mcp, and http frames including errors and stream timing", () => {
    const httpDraft: InteractionDraft = {
      kind: "http",
      request: {
        method: "get",
        url: "https://example.com/resource",
        headers: {},
      },
      response: { status: 204, headers: {} },
      timing: { offsetMs: 8, durationMs: 2, streamChunkOffsetsMs: [1, 2] },
    };
    const timeout: InteractionDraft = {
      kind: "llm",
      provider: "anthropic",
      request: {
        method: "POST",
        url: "https://api.anthropic.com/v1/messages",
        headers: {},
      },
      error: { type: "timeout", message: "upstream timed out" },
      timing,
    };
    const failed: InteractionDraft = mcpDraft({
      message: { jsonrpc: "2.0", id: 7, method: "tools/list" },
      response: { jsonrpc: "2.0", id: 7, error: { code: -32000, message: "nope" } },
    });
    const cassette = [llmDraft(), mcpDraft(), httpDraft, timeout, failed].reduce(
      (current, draft) => recordInteraction(current, draft),
      createCassette("round-trip", {
        recordedAt: "2026-12-08T00:00:00.000Z",
        meta: { generator: "agent-cassette-core@0.1.0", description: "round trip" },
      }),
    );

    const text = serializeCassette(cassette);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseCassette(text)).toEqual(cassette);
    expect(verifyIntegrity(cassette)).toEqual([]);
    expect(text.indexOf('"version"')).toBeLessThan(text.indexOf('"name"'));
    expect(text).toContain('"streamChunkOffsetsMs"');
    expect(text).toContain('"type": "timeout"');
    expect(text).toContain('"code": -32000');
  });

  it("sorts payload keys so insertion order does not change the file", () => {
    const left = recordInteraction(
      createCassette("order"),
      llmDraft({
        request: {
          method: "POST",
          url: "https://api.openai.com/v1/chat/completions",
          headers: { "content-type": "application/json" },
          body: { b: 1, a: { d: 4, c: 3 } },
        },
      }),
    );
    const right = recordInteraction(
      createCassette("order"),
      llmDraft({
        request: {
          method: "POST",
          url: "https://api.openai.com/v1/chat/completions",
          headers: { "content-type": "application/json" },
          body: { a: { c: 3, d: 4 }, b: 1 },
        },
      }),
    );

    expect(serializeCassette(left)).toBe(serializeCassette(right));
  });

  it("rejects unknown versions, broken json, seq gaps, duplicate ids, and illegal mcp shapes", () => {
    expect(() => parseCassette("{")).toThrow(CassetteFormatError);
    expect(() => parseCassette(JSON.stringify({ version: 2, name: "x", interactions: [] }))).toThrow(
      CassetteFormatError,
    );

    const cassette = recordInteraction(createCassette("bad"), mcpDraft());
    const parsed = JSON.parse(serializeCassette(cassette)) as { interactions: Array<{ seq: number }> };
    const first = parsed.interactions[0];
    if (first === undefined) {
      throw new Error("expected a frame");
    }
    first.seq = 4;
    expect(() => parseCassette(JSON.stringify(parsed))).toThrow(/seq must be 0/);

    expect(() =>
      recordInteraction(cassette, mcpDraft({ id: "0" })),
    ).toThrow(/duplicate interaction id/);
    expect(() =>
      recordInteraction(createCassette("stdio"), mcpDraft({ http: { request: httpEnvelope() } })),
    ).toThrow(/stdio interactions cannot include an http envelope/);
    expect(() =>
      recordInteraction(
        createCassette("http"),
        mcpDraft({ transport: "streamable-http", http: undefined }),
      ),
    ).toThrow(/streamable-http interactions require an http envelope/);
    expect(() =>
      recordInteraction(
        createCassette("note"),
        mcpDraft({
          message: { jsonrpc: "2.0", method: "notifications/progress" },
          response: { jsonrpc: "2.0", id: 1, result: {} },
        }),
      ),
    ).toThrow(/notifications cannot include a response/);
  });

  it("still verifies a committed version 1 cassette", async () => {
    const notes = fileURLToPath(
      new URL("../../../examples/notes-agent/cassettes/read-notes.cassette.json", import.meta.url),
    );
    const cassette = await readCassette(notes);
    expect(cassette.version).toBe(1);
    expect(cassette.interactions[0]?.match.sequence).toBeUndefined();
    expect(verifyIntegrity(cassette)).toEqual([]);
  });

  it("writes and reads a file, and refuses a tampered body", async () => {
    const cassette = recordInteraction(createCassette("disk"), mcpDraft());
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-"));
    const file = path.join(dir, "run.cassette.json");
    await writeCassette(file, cassette);
    expect(await readCassette(file)).toEqual(cassette);

    const tampered = structuredClone(cassette);
    const frame = tampered.interactions[0];
    if (frame === undefined || frame.kind !== "mcp") {
      throw new Error("expected an mcp frame");
    }
    frame.message = { ...frame.message, method: "tools/list" };
    expect(verifyIntegrity(tampered).some((issue) => issue.code === "input-hash")).toBe(true);
    expect(() => serializeCassette(tampered)).toThrow(CassetteIntegrityError);
    await writeRaw(file, JSON.stringify(tampered));
    await expect(readCassette(file)).rejects.toBeInstanceOf(CassetteIntegrityError);
    expect(await readCassette(file, { verify: false })).toMatchObject({ name: "disk" });
  });
});

function httpEnvelope(): { method: string; url: string; headers: Record<string, string> } {
  return { method: "POST", url: "http://127.0.0.1:9/mcp", headers: {} };
}

async function writeRaw(file: string, contents: string): Promise<void> {
  await writeFile(file, contents, "utf8");
}
