import { describe, expect, it } from "vitest";

import type { InteractionDraft } from "./drafts.js";
import { computeChainHash, createCassette, recordInteraction, verifyIntegrity } from "./index.js";
import { mcpDraft } from "./test-helpers.js";

describe("causal chain", () => {
  it("does not chain concurrent exchanges through each other, and orders sequence by start time", () => {
    let cassette = createCassette("overlap");
    cassette = recordInteraction(cassette, call("a", 10, 20, { n: "a" }));
    cassette = recordInteraction(cassette, call("b", 0, 100, { n: "b" }));
    cassette = recordInteraction(cassette, call("c", 100, 5, { n: "c" }));
    cassette = recordInteraction(
      cassette,
      mcpDraft({
        session: { id: "other", protocolVersion: "2025-06-18" },
        message: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ping", arguments: {} },
        },
        response: { jsonrpc: "2.0", id: 1, result: { ok: true } },
        timing: { offsetMs: 0, durationMs: 1 },
      }),
    );
    expect(verifyIntegrity(cassette)).toEqual([]);
    expect(cassette.version).toBe(1.1);

    const [first, second, third, other] = cassette.interactions;
    if (first === undefined || second === undefined || third === undefined || other === undefined) {
      throw new Error("expected four frames");
    }
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);
    expect(first.match.sequence).toBe(1);
    expect(second.match.sequence).toBe(0);
    expect(third.match.sequence).toBe(2);
    expect(other.match.sequence).toBe(0);

    expect(first.match.chainHash).toBe(computeChainHash(undefined, first.match.inputHash));
    expect(second.match.chainHash).toBe(computeChainHash(undefined, second.match.inputHash));
    expect(first.match.chainHash).not.toBe(computeChainHash(second.match.chainHash, first.match.inputHash));
    const merged = [first.match.chainHash, second.match.chainHash].sort().join("\n");
    expect(third.match.chainHash).toBe(computeChainHash(merged, third.match.inputHash));
    expect(other.match.chainHash).toBe(computeChainHash(undefined, other.match.inputHash));
  });

  it("chains zero-duration calls that share a millisecond", () => {
    let cassette = createCassette("instant");
    cassette = recordInteraction(cassette, call("a", 0, 0, { n: "a" }));
    cassette = recordInteraction(cassette, call("b", 0, 0, { n: "b" }));
    expect(verifyIntegrity(cassette)).toEqual([]);
    const [first, second] = cassette.interactions;
    if (first === undefined || second === undefined) {
      throw new Error("expected two frames");
    }
    expect(second.match.sequence).toBe(1);
    expect(second.match.chainHash).toBe(computeChainHash(first.match.chainHash, second.match.inputHash));
  });

  it("keeps the linear chain when calls do not overlap", () => {
    let cassette = createCassette("serial");
    cassette = recordInteraction(cassette, call("a", 0, 5, { n: "a" }));
    cassette = recordInteraction(cassette, call("b", 5, 5, { n: "b" }));
    const [first, second] = cassette.interactions;
    if (first === undefined || second === undefined) {
      throw new Error("expected two frames");
    }
    expect(first.match.sequence).toBe(0);
    expect(second.match.sequence).toBe(1);
    expect(second.match.chainHash).toBe(computeChainHash(first.match.chainHash, second.match.inputHash));
  });
});

function call(name: string, offsetMs: number, durationMs: number, result: unknown): InteractionDraft {
  return mcpDraft({
    session: { id: "sess", protocolVersion: "2025-06-18" },
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { name } },
    },
    response: { jsonrpc: "2.0", id: 1, result },
    timing: { offsetMs, durationMs },
  });
}
