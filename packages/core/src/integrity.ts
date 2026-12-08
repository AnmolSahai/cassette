import { CassetteIntegrityError, type IntegrityIssue } from "./errors.js";
import { computeChainHash, hashMatchMaterial } from "./hash.js";
import { matchMaterial, matchViewOf } from "./material.js";
import type { Cassette, Interaction } from "./schema.js";

export function verifyIntegrity(cassette: Cassette): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const seenIds = new Set<string>();
  const chainBySession = new Map<string, string>();
  const occurrenceByKey = new Map<string, number>();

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
    checkHashes(interaction, chainBySession, occurrenceByKey, issues);
  });

  return issues;
}

export function assertIntegrity(cassette: Cassette): void {
  const issues = verifyIntegrity(cassette);
  if (issues.length > 0) {
    throw new CassetteIntegrityError(issues);
  }
}

function checkHashes(
  interaction: Interaction,
  chainBySession: Map<string, string>,
  occurrenceByKey: Map<string, number>,
  issues: IntegrityIssue[],
): void {
  const computedHash = hashMatchMaterial(matchMaterial(matchViewOf(interaction)));
  if (computedHash !== interaction.match.inputHash) {
    issues.push({
      seq: interaction.seq,
      code: "input-hash",
      message: `stored ${interaction.match.inputHash}, computed ${computedHash}`,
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

  const countKey = `${sessionId}\0${interaction.match.inputHash}`;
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
