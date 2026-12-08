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
  const interaction = {
    ...redacted.value,
    seq: cassette.interactions.length,
    id: draft.id ?? String(cassette.interactions.length),
    match: {
      inputHash,
      chainHash: computeChainHash(chainOf(prior), inputHash),
      occurrence: prior.filter((item) => item.match.inputHash === inputHash).length,
    },
    redactions: redacted.redactions,
  };
  const next = parseCassetteValue({
    ...cassette,
    interactions: [...cassette.interactions, interaction],
  });
  assertIntegrity(next);
  return next;
}

function chainOf(prior: readonly Interaction[]): string | undefined {
  let chain: string | undefined;
  for (const interaction of prior) {
    chain = computeChainHash(chain, interaction.match.inputHash);
  }
  return chain;
}
