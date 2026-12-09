import { describe, expect, it } from "vitest";

import type { InteractionDraft, MatchRequest } from "./drafts.js";
import {
  CassetteMatcher,
  CassetteMismatchError,
  REDACTED,
  assertMatch,
  computeChainHash,
  createCassette,
  createMatchState,
  formatReplayGap,
  matchMaterial,
  matchNext,
  matchViewOf,
  parseCassette,
  recordInteraction,
  replayGaps,
  resolveSessionId,
  serializeCassette,
  verifyIntegrity,
} from "./index.js";
import { OPENAI_KEY, llmDraft, mcpDraft, recordAll } from "./test-helpers.js";

describe("request matching", () => {
  it("hashes redacted canonical requests and ignores key order, json-rpc ids, and auth headers", () => {
    const first = recordInteraction(
      createCassette("hash"),
      mcpDraft({
        message: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { arguments: { b: 1, a: 2 }, name: "read_file" },
        },
      }),
    );
    const second = recordInteraction(
      createCassette("hash"),
      mcpDraft({
        message: {
          jsonrpc: "2.0",
          id: "other",
          method: "tools/call",
          params: { name: "read_file", arguments: { a: 2, b: 1 } },
        },
      }),
    );
    const left = frame(first);
    const right = frame(second);
    expect(left.match.inputHash).toBe(right.match.inputHash);
    expect(left.match.chainHash).toBe(computeChainHash(undefined, left.match.inputHash));
    expect(left.match.occurrence).toBe(0);

    const llm = recordInteraction(
      createCassette("llm"),
      llmDraft({
        request: {
          method: "POST",
          url: "https://API.OpenAI.com:443/v1/chat/completions?b=1&a=2#skip",
          headers: {
            Authorization: `Bearer ${OPENAI_KEY}`,
            "Content-Type": "application/json",
          },
          body: {
            messages: [{ role: "user", content: "Read notes.txt" }],
            model: "gpt-4o-mini",
          },
        },
      }),
    );
    const matched = assertMatch(llm, createMatchState(), {
      kind: "llm",
      provider: "openai",
      request: {
        method: "post",
        url: "https://api.openai.com/v1/chat/completions?a=2&b=1",
        headers: { authorization: "Bearer different-secret", "x-request-id": "abc" },
        body: { model: "gpt-4o-mini", messages: [{ content: "Read notes.txt", role: "user" }] },
      },
    });
    expect(matched.interaction.seq).toBe(0);
    expect(JSON.stringify(llm)).not.toContain(OPENAI_KEY);
    expect(matchMaterial(matchViewOf(matched.interaction))).toMatchObject({
      provider: "openai",
      sessionId: "llm:openai",
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions?a=2&b=1",
    });
  });

  it("keeps a per-session chain so the same tool call can return a later state", () => {
    const cassette = recordAll("state", [
      tool("sess", "set_mode", { mode: "a" }, { ok: true }, 0),
      tool("sess", "list", {}, { items: ["a"] }, 10),
      tool("sess", "set_mode", { mode: "b" }, { ok: true }, 20),
      tool("sess", "list", {}, { items: ["b"] }, 30),
      tool("other", "list", {}, { items: ["elsewhere"] }, 40),
    ]);
    const frames = cassette.interactions;
    const listA = frames[1];
    const listB = frames[3];
    const other = frames[4];
    if (listA === undefined || listB === undefined || other === undefined) {
      throw new Error("expected frames");
    }
    expect(listA.match.inputHash).toBe(listB.match.inputHash);
    expect(listA.match.chainHash).not.toBe(listB.match.chainHash);
    expect(listA.match.occurrence).toBe(0);
    expect(listB.match.occurrence).toBe(1);
    expect(other.match.inputHash).not.toBe(listA.match.inputHash);
    expect(listB.match.chainHash).toBe(computeChainHash(frames[2]?.match.chainHash, listB.match.inputHash));

    const listRequest = toolRequest("sess", "list", {});
    let state = createMatchState();
    state = assertMatch(cassette, state, toolRequest("sess", "set_mode", { mode: "a" })).state;
    const firstList = assertMatch(cassette, state, listRequest);
    expect(resultOf(firstList.interaction)).toEqual({ items: ["a"] });
    state = assertMatch(cassette, firstList.state, toolRequest("sess", "set_mode", { mode: "b" })).state;
    const secondList = assertMatch(cassette, state, listRequest);
    expect(resultOf(secondList.interaction)).toEqual({ items: ["b"] });

    const otherOnly = assertMatch(cassette, createMatchState(), toolRequest("other", "list", {}));
    expect(resultOf(otherOnly.interaction)).toEqual({ items: ["elsewhere"] });
    expect(otherOnly.state.consumed).toEqual([4]);
  });

  it("fails strict replay loudly without consuming the frame, and serves duplicates in order", () => {
    const cassette = recordAll("strict", [
      tool("sess", "list", {}, { page: 1 }, 0),
      tool("sess", "list", { cursor: "p2" }, { page: 2 }, 5),
      tool("sess", "list", {}, { page: 3 }, 9),
    ]);
    const repeated = cassette.interactions[0];
    const paged = cassette.interactions[1];
    if (repeated === undefined || paged === undefined) {
      throw new Error("expected frames");
    }
    expect(repeated.match.inputHash).not.toBe(paged.match.inputHash);

    const state = createMatchState();
    const diverged = matchNext(cassette, state, toolRequest("sess", "list", { cursor: "nope" }));
    expect(diverged.ok).toBe(false);
    if (diverged.ok) {
      throw new Error("expected a mismatch");
    }
    expect(diverged.reason).toBe("diverged");
    expect(diverged.state).toBe(state);
    expect(diverged.message).toContain("Strict replay diverged");
    expect(diverged.message).toContain("tools/call list");
    expect(diverged.message).toContain("Closest candidate");
    expect(diverged.message).toContain("params.arguments.cursor");
    expect(diverged.message).toContain("nope");
    expect(() => assertMatch(cassette, state, toolRequest("sess", "list", { cursor: "nope" }))).toThrow(
      CassetteMismatchError,
    );

    const matcher = new CassetteMatcher(cassette);
    expect(resultOf(matcher.assert(toolRequest("sess", "list", {})))).toEqual({ page: 1 });
    expect(resultOf(matcher.assert(toolRequest("sess", "list", { cursor: "p2" })))).toEqual({ page: 2 });
    expect(resultOf(matcher.assert(toolRequest("sess", "list", {})))).toEqual({ page: 3 });
    const exhausted = matcher.match(toolRequest("sess", "list", {}));
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.reason).toBe("exhausted");
    }
  });

  it("matches a different key before earlier calls, and still serves identical keys in recorded order", () => {
    const cassette = recordAll("pool", [
      tool("sess", "list", {}, { page: 1 }, 0),
      tool("sess", "list", { cursor: "p2" }, { page: 2 }, 10),
      tool("sess", "list", {}, { page: 3 }, 20),
    ]);
    const matcher = new CassetteMatcher(cassette);
    expect(resultOf(matcher.assert(toolRequest("sess", "list", { cursor: "p2" })))).toEqual({ page: 2 });
    expect(resultOf(matcher.assert(toolRequest("sess", "list", {})))).toEqual({ page: 1 });
    expect(resultOf(matcher.assert(toolRequest("sess", "list", {})))).toEqual({ page: 3 });
    expect(replayGaps(cassette, matcher.getState().consumed)).toEqual([]);
  });

  it("reports the unconsumed set when a replay stops early", () => {
    const cassette = recordAll("gap", [
      tool("sess", "list", {}, { page: 1 }, 0),
      tool("sess", "ping", {}, { ok: true }, 10),
    ]);
    const matched = assertMatch(cassette, createMatchState(), toolRequest("sess", "list", {}));
    const missing = replayGaps(cassette, matched.state.consumed);
    expect(missing.map((interaction) => interaction.seq)).toEqual([1]);
    expect(formatReplayGap(missing)).toContain("tools/call ping");
  });

  it("reads a version 1 cassette and matches it from the pool", () => {
    const recorded = recordAll("legacy", [
      tool("sess", "list", {}, { page: 1 }, 0),
      tool("sess", "ping", {}, { ok: true }, 10),
    ]);
    const raw = JSON.parse(serializeCassette(recorded)) as {
      version: number;
      interactions: { match: { sequence?: number } }[];
    };
    raw.version = 1;
    for (const frame of raw.interactions) {
      delete frame.match.sequence;
    }
    const legacy = parseCassette(JSON.stringify(raw));
    expect(legacy.version).toBe(1);
    expect(verifyIntegrity(legacy)).toEqual([]);
    expect(legacy.interactions[0]?.match.sequence).toBeUndefined();
    const pagedFirst = assertMatch(legacy, createMatchState(), toolRequest("sess", "ping", {}));
    expect(pagedFirst.interaction.seq).toBe(1);
    expect(replayGaps(legacy, pagedFirst.state.consumed).map((interaction) => interaction.seq)).toEqual([0]);
  });

  it("hash mode finds the nth identical call without consuming unrelated earlier frames", () => {
    const cassette = recordAll("hash", [
      tool("sess", "set_mode", { mode: "a" }, { ok: true }, 0),
      tool("sess", "list", {}, { items: ["a"] }, 1),
      notification(),
      tool("sess", "list", {}, { items: ["a2"] }, 2),
    ]);
    const hashOptions = { mode: "hash" as const };
    const first = matchNext(cassette, createMatchState(), toolRequest("sess", "list", {}), hashOptions);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("expected a hit");
    }
    expect(first.index).toBe(1);
    expect(resultOf(first.interaction)).toEqual({ items: ["a"] });

    const second = matchNext(cassette, first.state, toolRequest("sess", "list", {}), hashOptions);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error("expected the second hit");
    }
    expect(resultOf(second.interaction)).toEqual({ items: ["a2"] });

    const mode = matchNext(cassette, second.state, toolRequest("sess", "set_mode", { mode: "a" }), {
      mode: "strict",
    });
    expect(mode.ok).toBe(true);
    if (mode.ok) {
      expect(mode.index).toBe(0);
    }

    const missing = matchNext(cassette, createMatchState(), toolRequest("sess", "missing", {}), hashOptions);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe("not-found");
    }
  });

  it("skips server-to-client frames when matching a client, and ignores the streamable http port", () => {
    const cassette = recordAll("transport", [
      mcpDraft({
        direction: "server-to-client",
        message: { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
        response: undefined,
      }),
      mcpDraft({
        transport: "streamable-http",
        http: {
          request: {
            method: "POST",
            url: "http://127.0.0.1:4000/mcp",
            headers: { authorization: "Bearer super-secret" },
          },
          response: { status: 200, headers: { "content-type": "application/json" } },
        },
      }),
    ]);
    const text = JSON.stringify(cassette);
    expect(text).not.toContain("super-secret");
    expect(text).toContain(REDACTED);

    const hit = assertMatch(cassette, createMatchState(), {
      kind: "mcp",
      transport: "streamable-http",
      session: { id: "sess", protocolVersion: "2025-06-18" },
      direction: "client-to-server",
      message: {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "read_file", arguments: { path: "notes.txt" } },
      },
      http: {
        request: { method: "POST", url: "http://127.0.0.1:5000/mcp", headers: {} },
      },
    });
    expect(hit.interaction.seq).toBe(1);
    expect(hit.state.consumed).toEqual([1]);

    const progress = assertMatch(cassette, createMatchState(), {
      kind: "mcp",
      transport: "stdio",
      session: { id: "sess", protocolVersion: "2025-06-18" },
      direction: "server-to-client",
      message: { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
    });
    expect(progress.interaction.seq).toBe(0);
  });

  it("treats a changed protocol version as a different request and chains interleaved sessions apart", () => {
    const cassette = recordAll("sessions", [
      tool("s1", "ping", {}, { n: 1 }, 0),
      tool("s2", "ping", {}, { n: 2 }, 1),
      tool("s1", "ping", { again: true }, { n: 3 }, 2),
    ]);
    const third = cassette.interactions[2];
    const first = cassette.interactions[0];
    if (third === undefined || first === undefined) {
      throw new Error("expected frames");
    }
    expect(third.match.chainHash).toBe(computeChainHash(first.match.chainHash, third.match.inputHash));
    expect(resolveSessionId(toolRequest("s1", "ping", {}))).toBe("s1");

    const diverged = matchNext(cassette, createMatchState(), toolRequest("s1", "ping", {}, "1999-01-01"));
    expect(diverged.ok).toBe(false);
    if (!diverged.ok) {
      expect(diverged.reason).toBe("diverged");
    }
  });
});

function tool(
  session: string,
  name: string,
  args: unknown,
  result: unknown,
  offsetMs: number,
): InteractionDraft {
  return mcpDraft({
    session: { id: session, protocolVersion: "2025-06-18" },
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    response: { jsonrpc: "2.0", id: 1, result },
    timing: { offsetMs, durationMs: 1 },
  });
}

function toolRequest(
  session: string,
  name: string,
  args: unknown,
  protocolVersion = "2025-06-18",
): MatchRequest {
  return {
    kind: "mcp",
    transport: "stdio",
    session: { id: session, protocolVersion },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  };
}

function notification(): InteractionDraft {
  return mcpDraft({
    direction: "server-to-client",
    message: { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } },
    response: undefined,
    timing: { offsetMs: 2, durationMs: 0 },
  });
}

function frame(cassette: ReturnType<typeof recordInteraction>) {
  const interaction = cassette.interactions[0];
  if (interaction === undefined) {
    throw new Error("expected a frame");
  }
  return interaction;
}

function resultOf(interaction: { kind: string; response?: unknown }): unknown {
  if (interaction.kind !== "mcp" || interaction.response === undefined) {
    throw new Error("expected an mcp response");
  }
  if (typeof interaction.response !== "object" || interaction.response === null || !("result" in interaction.response)) {
    throw new Error("expected a result");
  }
  return interaction.response.result;
}
