import { assertNever } from "./assertNever.js";
import { computeChainHash } from "./hash.js";
import type { Cassette } from "./schema.js";

export interface CausalFrame {
  seq: number;
  sessionId: string;
  offsetMs: number;
  durationMs: number;
  inputHash: string;
}

export interface CausalAssignment {
  chainHash: string;
  sequence: number;
}

/**
 * Version 1 chains frames in commit order. Version 1.1 chains each frame to the
 * exchanges that had already finished when it started, so overlapping calls do
 * not encode which response came back first.
 */
export function usesCausalChain(version: Cassette["version"]): boolean {
  switch (version) {
    case 1:
      return false;
    case 1.1:
      return true;
    default:
      return assertNever(version);
  }
}

/**
 * Assign `chainHash` and `sequence` for every frame.
 * Parents are the causal frontier: exchanges that finished before this one
 * started. A same-millisecond tie keeps the lower `seq` as the parent so a
 * sequential handoff and two zero-duration calls stay acyclic.
 * Concurrent exchanges share that frontier, so their hashes do not include
 * each other. `sequence` orders a session by that generation, then start time.
 */
export function assignCausal(frames: readonly CausalFrame[]): Map<number, CausalAssignment> {
  const result = new Map<number, CausalAssignment>();
  const bySession = new Map<string, CausalFrame[]>();
  for (const frame of frames) {
    const group = bySession.get(frame.sessionId);
    if (group === undefined) {
      bySession.set(frame.sessionId, [frame]);
    } else {
      group.push(frame);
    }
  }
  for (const group of bySession.values()) {
    const chainBySeq = new Map<number, string>();
    const pending = [...group];
    while (pending.length > 0) {
      const readyAt = pending.findIndex((frame) =>
        predecessors(group, frame).every((parent) => chainBySeq.has(parent.seq)),
      );
      const frame = readyAt === -1 ? undefined : pending.splice(readyAt, 1)[0];
      if (frame === undefined) {
        throw new Error("Cassette timings do not form a causal order");
      }
      const parents = frontier(predecessors(group, frame));
      const parentChains: string[] = [];
      for (const parent of parents) {
        const chain = chainBySeq.get(parent.seq);
        if (chain === undefined) {
          throw new Error(`Causal parent seq ${parent.seq} has no chain hash`);
        }
        parentChains.push(chain);
      }
      chainBySeq.set(frame.seq, causalChainHash(parentChains, frame.inputHash));
    }
    const ranked = [...group].sort((left, right) => {
      const generation = predecessors(group, left).length - predecessors(group, right).length;
      if (generation !== 0) {
        return generation;
      }
      if (left.offsetMs !== right.offsetMs) {
        return left.offsetMs - right.offsetMs;
      }
      return left.seq - right.seq;
    });
    ranked.forEach((frame, index) => {
      const chainHash = chainBySeq.get(frame.seq);
      if (chainHash === undefined) {
        throw new Error(`Missing causal chain for seq ${frame.seq}`);
      }
      result.set(frame.seq, { chainHash, sequence: index });
    });
  }
  return result;
}

/** One parent keeps the version 1 formula. Several parents are sorted so completion order cannot change the hash. */
export function causalChainHash(parentChains: readonly string[], inputHash: string): string {
  if (parentChains.length === 0) {
    return computeChainHash(undefined, inputHash);
  }
  if (parentChains.length === 1) {
    const only = parentChains[0];
    if (only === undefined) {
      return computeChainHash(undefined, inputHash);
    }
    return computeChainHash(only, inputHash);
  }
  const sorted = [...parentChains].sort(compareString);
  return computeChainHash(sorted.join("\n"), inputHash);
}

function predecessors(group: readonly CausalFrame[], frame: CausalFrame): CausalFrame[] {
  return group.filter((other) => isBefore(other, frame));
}

function frontier(parents: readonly CausalFrame[]): CausalFrame[] {
  return parents.filter((candidate) => !parents.some((other) => isBefore(candidate, other)));
}

/**
 * `other` finished before `frame` started.
 * Equal timestamps use `seq` so two zero-duration calls at the same millisecond
 * cannot be each other's parent. The earlier commit stays the parent, which
 * matches a sequential call that starts on the same millisecond the previous one ended.
 */
function isBefore(other: CausalFrame, frame: CausalFrame): boolean {
  if (other.seq === frame.seq) {
    return false;
  }
  const done = completedAt(other);
  if (done < frame.offsetMs) {
    return true;
  }
  return done === frame.offsetMs && other.seq < frame.seq;
}

function completedAt(frame: CausalFrame): number {
  return frame.offsetMs + frame.durationMs;
}

function compareString(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
