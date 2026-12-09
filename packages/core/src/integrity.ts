import { assignCausal, usesCausalChain, type CausalFrame } from "./causal.js";
import { CassetteIntegrityError, type IntegrityIssue } from "./errors.js";
import { computeChainHash, hashMatchMaterial } from "./hash.js";
import { matchMaterial, matchViewOf } from "./material.js";
import type { Cassette, Interaction } from "./schema.js";

export function verifyIntegrity(cassette: Cassette): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const seenIds = new Set<string>();
  const chainBySession = new Map<string, string>();
  const occurrenceByKey = new Map<string, number>();
  const causal = usesCausalChain(cassette.version);
  const assigned = causal ? assignCausal(cassette.interactions.map(toFrame)) : undefined;

  cassette.interactions.forEach((interaction, index) => {
    if (interaction.seq !== index) {
      issues.push({
        seq: interaction.seq,
        code: "seq",
        message: `expected seq ${index}`,
      });
    }
    if (seenIds.has(interaction.id)) {
      issues.push({
        seq: interaction.seq,
        code: "id",
        message: `duplicate id ${interaction.id}`,
      });
    }
    seenIds.add(interaction.id);
    checkInputHash(interaction, issues);
    checkOccurrence(interaction, occurrenceByKey, issues);
    if (causal) {
      checkCausal(interaction, assigned, issues);
      return;
    }
    checkLinearChain(interaction, chainBySession, issues);
  });

  return issues;
}

export function assertIntegrity(cassette: Cassette): void {
  const issues = verifyIntegrity(cassette);
  if (issues.length > 0) {
    throw new CassetteIntegrityError(issues);
  }
}

function checkInputHash(interaction: Interaction, issues: IntegrityIssue[]): void {
  const computedHash = hashMatchMaterial(matchMaterial(matchViewOf(interaction)));
  if (computedHash !== interaction.match.inputHash) {
    issues.push({
      seq: interaction.seq,
      code: "input-hash",
      message: `stored ${interaction.match.inputHash}, computed ${computedHash}`,
    });
  }
}

function checkOccurrence(
  interaction: Interaction,
  occurrenceByKey: Map<string, number>,
  issues: IntegrityIssue[],
): void {
  const countKey = `${interaction.session.id}\0${interaction.match.inputHash}`;
  const occurrence = occurrenceByKey.get(countKey) ?? 0;
  if (occurrence !== interaction.match.occurrence) {
    issues.push({
      seq: interaction.seq,
      code: "occurrence",
      message: `stored ${interaction.match.occurrence}, computed ${occurrence}`,
    });
  }
  occurrenceByKey.set(countKey, occurrence + 1);
}

function checkLinearChain(
  interaction: Interaction,
  chainBySession: Map<string, string>,
  issues: IntegrityIssue[],
): void {
  if (interaction.match.sequence !== undefined) {
    issues.push({
      seq: interaction.seq,
      code: "sequence",
      message: "version 1 interactions cannot include match.sequence",
    });
  }
  const sessionId = interaction.session.id;
  const previous = chainBySession.get(sessionId);
  const chainHash = computeChainHash(previous, interaction.match.inputHash);
  if (chainHash !== interaction.match.chainHash) {
    issues.push({
      seq: interaction.seq,
      code: "chain-hash",
      message: `stored ${interaction.match.chainHash}, computed ${chainHash}`,
    });
  }
  chainBySession.set(sessionId, chainHash);
}

function checkCausal(
  interaction: Interaction,
  assigned: Map<number, { chainHash: string; sequence: number }> | undefined,
  issues: IntegrityIssue[],
): void {
  const next = assigned?.get(interaction.seq);
  if (next === undefined) {
    issues.push({
      seq: interaction.seq,
      code: "chain-hash",
      message: "no causal chain could be assigned",
    });
    return;
  }
  if (next.chainHash !== interaction.match.chainHash) {
    issues.push({
      seq: interaction.seq,
      code: "chain-hash",
      message: `stored ${interaction.match.chainHash}, computed ${next.chainHash}`,
    });
  }
  if (interaction.match.sequence !== next.sequence) {
    issues.push({
      seq: interaction.seq,
      code: "sequence",
      message: `stored ${interaction.match.sequence ?? "none"}, computed ${next.sequence}`,
    });
  }
}

function toFrame(interaction: Interaction): CausalFrame {
  return {
    seq: interaction.seq,
    sessionId: interaction.session.id,
    offsetMs: interaction.timing.offsetMs,
    durationMs: interaction.timing.durationMs,
    inputHash: interaction.match.inputHash,
  };
}
