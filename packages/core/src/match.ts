import { assertNever } from "./assertNever.js";
import type { MatchRequest } from "./drafts.js";
import { CassetteMismatchError, type MatchExpectation } from "./errors.js";
import { diffFields } from "./fieldDiff.js";
import { hashMatchMaterial } from "./hash.js";
import { asMatchView, matchMaterial, matchViewOf, type MatchView } from "./material.js";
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

export interface ReplayGapOptions {
  /** Hybrid replay calls the model live, so recorded LLM frames stay unconsumed. */
  ignoreLlm?: boolean;
}

export function createMatchState(): MatchState {
  return { consumed: [] };
}

/**
 * Recorded exchanges the replay did not consume.
 * Server-to-client MCP frames are omitted: the proxy emits those itself.
 */
export function replayGaps(
  cassette: Cassette,
  consumed: readonly number[],
  options: ReplayGapOptions = {},
): Interaction[] {
  const seen = new Set(consumed);
  return cassette.interactions.filter((interaction) => {
    if (seen.has(interaction.seq)) {
      return false;
    }
    if (interaction.kind === "mcp" && interaction.direction === "server-to-client") {
      return false;
    }
    if (options.ignoreLlm === true && interaction.kind === "llm") {
      return false;
    }
    return true;
  });
}

export function formatReplayGap(missing: readonly Interaction[]): string {
  const lines = missing.map((interaction) => `  seq ${interaction.seq}  ${summarizeInteraction(interaction)}`);
  return `Replay ended early. These recorded calls were not made:\n${lines.join("\n")}`;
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

interface PreparedRequest {
  inputHash: string;
  summary: string;
  view: MatchView;
}

function prepareRequest(request: MatchRequest, rules: readonly RedactionRule[]): PreparedRequest {
  const redacted = asMatchView(redact(normalizeMatchRequest(request), rules).value);
  return {
    inputHash: hashMatchMaterial(matchMaterial(redacted)),
    summary: summarizeView(redacted),
    view: redacted,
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
  prepared: PreparedRequest,
  sessionId: string,
): MatchResult {
  // Earliest unconsumed exchange with this canonical request. Identical keys
  // stay in recorded order because candidates are already in seq order.
  const found = candidates.find((interaction) => interaction.match.inputHash === prepared.inputHash);
  if (found !== undefined) {
    return hit(found, state);
  }
  if (candidates.length === 0) {
    return exhausted(state, prepared, sessionId);
  }
  const closest = closestCandidate(candidates, prepared.view);
  const expected = {
    seq: closest.seq,
    inputHash: closest.match.inputHash,
    summary: summarizeInteraction(closest),
  };
  return {
    ok: false,
    reason: "diverged",
    actualHash: prepared.inputHash,
    expected,
    message: [
      `Strict replay diverged in session ${sessionId}. No recorded exchange matches ${prepared.summary} (${prepared.inputHash}).`,
      `Closest candidate is seq ${closest.seq} ${expected.summary} (${closest.match.inputHash}).`,
      describeMismatch(closest, prepared.view),
    ].join("\n"),
    state,
  };
}

function closestCandidate(candidates: readonly Interaction[], view: MatchView): Interaction {
  const actual = requestFocus(view);
  let best = candidates[0];
  if (best === undefined) {
    throw new Error("closestCandidate requires a candidate");
  }
  let bestDistance = diffFields(requestFocus(matchViewOf(best)), actual).distance;
  for (const candidate of candidates.slice(1)) {
    const distance = diffFields(requestFocus(matchViewOf(candidate)), actual).distance;
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function describeMismatch(candidate: Interaction, view: MatchView): string {
  const focus = diffFields(requestFocus(matchViewOf(candidate)), requestFocus(view));
  if (focus.distance > 0) {
    return focus.text;
  }
  const material = diffFields(matchMaterial(matchViewOf(candidate)), matchMaterial(view));
  if (material.distance > 0) {
    return material.text;
  }
  return "Recorded request hash differs, and the normalized fields are identical.";
}

function requestFocus(view: MatchView): unknown {
  switch (view.kind) {
    case "mcp":
      return { method: view.message.method, params: view.message.params ?? null };
    case "llm":
    case "http":
      return { method: view.request.method, url: view.request.url, body: view.request.body ?? null };
    default:
      return assertNever(view);
  }
}

function matchByHash(
  candidates: readonly Interaction[],
  state: MatchState,
  prepared: PreparedRequest,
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

function exhausted(state: MatchState, prepared: PreparedRequest, sessionId: string): MatchResult {
  return {
    ok: false,
    reason: "exhausted",
    actualHash: prepared.inputHash,
    message: `Replay exhausted session ${sessionId}; no unused ${prepared.summary} interaction remains (${prepared.inputHash}).`,
    state,
  };
}
