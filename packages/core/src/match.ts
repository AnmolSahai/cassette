import { assertNever } from "./assertNever.js";
import type { MatchRequest } from "./drafts.js";
import { CassetteMismatchError, type MatchExpectation } from "./errors.js";
import { hashMatchMaterial } from "./hash.js";
import { asMatchView, matchMaterial } from "./material.js";
import { normalizeMatchRequest, resolveSessionId } from "./normalize.js";
import { defaultRedactionRules, redact, type RedactionRule } from "./redact.js";
import type { Cassette, Interaction } from "./schema.js";
import { summarizeInteraction, summarizeView } from "./summary.js";

export interface MatchState {
  readonly consumed: readonly number[];
}

export type MatchMode = "strict" | "hash";

export interface MatchOptions {
  mode?: MatchMode;
  rules?: readonly RedactionRule[];
}

export type MatchResult =
  | {
      ok: true;
      index: number;
      interaction: Interaction;
      state: MatchState;
    }
  | {
      ok: false;
      reason: "diverged" | "not-found" | "exhausted";
      actualHash: string;
      expected?: MatchExpectation;
      message: string;
      state: MatchState;
    };

export function createMatchState(): MatchState {
  return { consumed: [] };
}

export function matchNext(
  cassette: Cassette,
  state: MatchState,
  request: MatchRequest,
  options: MatchOptions = {},
): MatchResult {
  const rules = options.rules ?? defaultRedactionRules;
  const mode = options.mode ?? "strict";
  const prepared = prepareRequest(request, rules);
  const candidates = listCandidates(cassette, state, request);
  const sessionId = resolveSessionId(request);

  switch (mode) {
    case "strict":
      return matchStrict(candidates, state, prepared, sessionId);
    case "hash":
      return matchByHash(candidates, state, prepared, sessionId);
    default:
      return assertNever(mode);
  }
}

export function assertMatch(
  cassette: Cassette,
  state: MatchState,
  request: MatchRequest,
  options: MatchOptions = {},
): { interaction: Interaction; state: MatchState } {
  const result = matchNext(cassette, state, request, options);
  if (!result.ok) {
    throw new CassetteMismatchError(result.message, result.reason, result.actualHash, result.expected);
  }
  return { interaction: result.interaction, state: result.state };
}

export class CassetteMatcher {
  private state: MatchState;

  constructor(
    private readonly cassette: Cassette,
    private readonly options: MatchOptions = {},
  ) {
    this.state = createMatchState();
  }

  match(request: MatchRequest): MatchResult {
    const result = matchNext(this.cassette, this.state, request, this.options);
    this.state = result.state;
    return result;
  }

  assert(request: MatchRequest): Interaction {
    const matched = assertMatch(this.cassette, this.state, request, this.options);
    this.state = matched.state;
    return matched.interaction;
  }

  getState(): MatchState {
    return this.state;
  }
}

function prepareRequest(request: MatchRequest, rules: readonly RedactionRule[]): { inputHash: string; summary: string } {
  const redacted = asMatchView(redact(normalizeMatchRequest(request), rules).value);
  return {
    inputHash: hashMatchMaterial(matchMaterial(redacted)),
    summary: summarizeView(redacted),
  };
}

function listCandidates(cassette: Cassette, state: MatchState, request: MatchRequest): Interaction[] {
  const sessionId = resolveSessionId(request);
  return cassette.interactions.filter((interaction) => {
    if (state.consumed.includes(interaction.seq)) {
      return false;
    }
    if (interaction.kind !== request.kind) {
      return false;
    }
    if (interaction.session.id !== sessionId) {
      return false;
    }
    if (request.kind === "mcp" && interaction.kind === "mcp" && interaction.direction !== request.direction) {
      return false;
    }
    return true;
  });
}

function matchStrict(
  candidates: readonly Interaction[],
  state: MatchState,
  prepared: { inputHash: string; summary: string },
  sessionId: string,
): MatchResult {
  const next = candidates[0];
  if (next === undefined) {
    return exhausted(state, prepared, sessionId);
  }
  if (next.match.inputHash !== prepared.inputHash) {
    const expected = {
      seq: next.seq,
      inputHash: next.match.inputHash,
      summary: summarizeInteraction(next),
    };
    return {
      ok: false,
      reason: "diverged",
      actualHash: prepared.inputHash,
      expected,
      message: `Strict replay diverged at seq ${next.seq} in session ${sessionId} (${expected.summary}). Expected ${expected.inputHash}, received ${prepared.inputHash} (${prepared.summary}).`,
      state,
    };
  }
  return hit(next, state);
}

function matchByHash(
  candidates: readonly Interaction[],
  state: MatchState,
  prepared: { inputHash: string; summary: string },
  sessionId: string,
): MatchResult {
  if (candidates.length === 0) {
    return exhausted(state, prepared, sessionId);
  }
  const found = candidates.find((interaction) => interaction.match.inputHash === prepared.inputHash);
  if (found === undefined) {
    return {
      ok: false,
      reason: "not-found",
      actualHash: prepared.inputHash,
      message: `No recorded interaction in session ${sessionId} matches ${prepared.summary} (${prepared.inputHash}).`,
      state,
    };
  }
  return hit(found, state);
}

function hit(interaction: Interaction, state: MatchState): MatchResult {
  return {
    ok: true,
    index: interaction.seq,
    interaction,
    state: { consumed: [...state.consumed, interaction.seq] },
  };
}

function exhausted(
  state: MatchState,
  prepared: { inputHash: string; summary: string },
  sessionId: string,
): MatchResult {
  return {
    ok: false,
    reason: "exhausted",
    actualHash: prepared.inputHash,
    message: `Replay exhausted session ${sessionId}; no unused ${prepared.summary} interaction remains (${prepared.inputHash}).`,
    state,
  };
}
