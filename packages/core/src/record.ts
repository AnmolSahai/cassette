import { assignCausal, usesCausalChain, type CausalFrame } from "./causal.js";
import { CASSETTE_VERSION } from "./constants.js";
import type { InteractionDraft } from "./drafts.js";
import { CassetteFormatError } from "./errors.js";
import { computeChainHash, hashMatchMaterial } from "./hash.js";
import { assertIntegrity } from "./integrity.js";
import { asMatchView, matchMaterial } from "./material.js";
import { normalizeDraft } from "./normalize.js";
import { parseCassetteValue } from "./parse.js";
import { isPlainObject } from "./plainObject.js";
import { defaultRedactionRules, redact, type RedactionRule } from "./redact.js";
import type { Cassette, Interaction } from "./schema.js";

export interface CreateCassetteOptions {
  recordedAt?: string;
  meta?: Record<string, string>;
}

export interface RecordOptions {
  rules?: readonly RedactionRule[];
}

export function createCassette(name: string, options: CreateCassetteOptions = {}): Cassette {
  return parseCassetteValue({
    version: CASSETTE_VERSION,
    name,
    ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
    ...(options.meta !== undefined ? { meta: options.meta } : {}),
    interactions: [],
  });
}

export function recordInteraction(
  cassette: Cassette,
  draft: InteractionDraft,
  options: RecordOptions = {},
): Cassette {
  const rules = options.rules ?? defaultRedactionRules;
  const normalized = normalizeDraft(draft);
  const redacted = redact(normalized, rules);
  if (!isPlainObject(redacted.value)) {
    throw new CassetteFormatError("Redaction must leave the interaction as an object");
  }
  const view = asMatchView(redacted.value);
  const inputHash = hashMatchMaterial(matchMaterial(view));
  const sessionId = view.session.id;
  const prior = cassette.interactions.filter((interaction) => interaction.session.id === sessionId);
  const seq = cassette.interactions.length;
  const causal = usesCausalChain(cassette.version);
  const interaction = {
    ...redacted.value,
    seq,
    id: draft.id ?? String(seq),
    match: {
      inputHash,
      chainHash: causal ? inputHash : computeChainHash(chainOf(prior), inputHash),
      occurrence: prior.filter((item) => item.match.inputHash === inputHash).length,
    },
    redactions: redacted.redactions,
  };
  const appended = [...cassette.interactions, interaction];
  const next = parseCassetteValue({
    ...cassette,
    interactions: causal ? stampCausal(appended) : appended,
  });
  assertIntegrity(next);
  return next;
}

interface Stampable {
  seq: number;
  sessionId: string;
  offsetMs: number;
  durationMs: number;
  inputHash: string;
  occurrence: number;
}

function stampCausal(interactions: readonly unknown[]): unknown[] {
  const frames = interactions.map(asStampable);
  const assigned = assignCausal(
    frames.map(
      (frame): CausalFrame => ({
        seq: frame.seq,
        sessionId: frame.sessionId,
        offsetMs: frame.offsetMs,
        durationMs: frame.durationMs,
        inputHash: frame.inputHash,
      }),
    ),
  );
  return interactions.map((frame, index) => {
    const stamp = frames[index];
    if (stamp === undefined || !isPlainObject(frame)) {
      throw new CassetteFormatError("Interaction is missing match metadata");
    }
    const next = assigned.get(stamp.seq);
    if (next === undefined) {
      throw new CassetteFormatError(`No causal assignment for seq ${stamp.seq}`);
    }
    return {
      ...frame,
      match: {
        inputHash: stamp.inputHash,
        chainHash: next.chainHash,
        occurrence: stamp.occurrence,
        sequence: next.sequence,
      },
    };
  });
}

function asStampable(frame: unknown): Stampable {
  if (!isPlainObject(frame) || typeof frame["seq"] !== "number") {
    throw new CassetteFormatError("Interaction is missing seq");
  }
  if (!isPlainObject(frame["session"]) || typeof frame["session"]["id"] !== "string") {
    throw new CassetteFormatError("Interaction is missing a session id");
  }
  if (
    !isPlainObject(frame["timing"]) ||
    typeof frame["timing"]["offsetMs"] !== "number" ||
    typeof frame["timing"]["durationMs"] !== "number"
  ) {
    throw new CassetteFormatError("Interaction is missing timing");
  }
  if (
    !isPlainObject(frame["match"]) ||
    typeof frame["match"]["inputHash"] !== "string" ||
    typeof frame["match"]["occurrence"] !== "number"
  ) {
    throw new CassetteFormatError("Interaction is missing match metadata");
  }
  return {
    seq: frame["seq"],
    sessionId: frame["session"]["id"],
    offsetMs: frame["timing"]["offsetMs"],
    durationMs: frame["timing"]["durationMs"],
    inputHash: frame["match"]["inputHash"],
    occurrence: frame["match"]["occurrence"],
  };
}

function chainOf(prior: readonly Interaction[]): string | undefined {
  let chain: string | undefined;
  for (const interaction of prior) {
    chain = computeChainHash(chain, interaction.match.inputHash);
  }
  return chain;
}
