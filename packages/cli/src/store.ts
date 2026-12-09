import {
  createCassette,
  formatReplayGap,
  replayGaps,
  type Cassette,
  type CassetteMode,
  type McpTransport,
} from "agent-cassette-core";

import { diffCassettes, type HybridReplayOptions } from "./trajectory.js";

export interface Divergence {
  message: string;
}

export interface FinishInput {
  consumed: readonly number[];
  live?: Cassette;
  /** A mutating fault was injected, so a later recovery path is not a failure. */
  faultRecovery?: boolean;
}

export interface FinishReport {
  divergence?: Divergence;
  hybridText?: string;
  hybridSame?: boolean;
}

/**
 * Divergence and hybrid comparison for one CLI session.
 * The proxies own recording and matching. This object only decides the exit.
 */
export class CassetteStore {
  readonly mode: CassetteMode;
  private readonly cassette: Cassette;
  private readonly compare: HybridReplayOptions | undefined;
  private divergence: Divergence | undefined;
  private onDivergence: (() => void) | undefined;

  constructor(options: {
    mode: CassetteMode;
    cassette: Cassette;
    compare?: HybridReplayOptions;
    onDivergence?: () => void;
  }) {
    this.mode = options.mode;
    this.cassette = options.cassette;
    this.compare = options.compare;
    this.onDivergence = options.onDivergence;
  }

  setOnDivergence(callback: () => void): void {
    this.onDivergence = callback;
  }

  diverge(message: string): Divergence {
    if (this.divergence !== undefined) {
      return this.divergence;
    }
    this.divergence = { message };
    const notify = this.onDivergence;
    if (notify !== undefined) {
      setImmediate(notify);
    }
    return this.divergence;
  }

  finish(input: FinishInput): FinishReport {
    const divergence =
      input.faultRecovery === true
        ? this.divergence
        : this.divergence ?? unconsumedDivergence(this.cassette, input.consumed, this.mode, (message) => this.diverge(message));
    if (this.mode !== "replay-hybrid" || input.live === undefined) {
      return divergence === undefined ? {} : { divergence };
    }
    const diff = diffCassettes(this.cassette, input.live, this.compare ?? {});
    const verdict = hybridVerdict(diff.sameTools, diff.sameFinalState);
    if (input.faultRecovery === true) {
      return {
        hybridSame: true,
        hybridText: `HYBRID REPLAY\n${diff.text}\n\n${verdict}\n\nFaults were injected. This comparison is informational. Assert on the agent's behavior.`,
      };
    }
    const hybridSame = divergence === undefined && diff.same;
    return {
      ...(divergence !== undefined ? { divergence } : {}),
      hybridSame,
      hybridText: `HYBRID REPLAY\n${diff.text}\n\n${verdict}`,
    };
  }
}

export function cassetteForRecord(input: {
  name: string;
  description?: string;
  openaiUpstream: string;
  anthropicUpstream: string;
  mcpUpstream?: string;
  mcpTransport: McpTransport;
  mcpSessionId: string;
}): Cassette {
  return createCassette(input.name, {
    meta: {
      generator: "agent-cassette@0.1.0",
      description: input.description ?? "Recorded by agent-cassette",
      openaiUpstream: input.openaiUpstream,
      anthropicUpstream: input.anthropicUpstream,
      ...(input.mcpUpstream !== undefined ? { mcpUpstream: input.mcpUpstream } : {}),
      mcpTransport: input.mcpTransport,
      mcpSessionId: input.mcpSessionId,
    },
  });
}

function unconsumedDivergence(
  cassette: Cassette,
  consumedSeqs: readonly number[],
  mode: CassetteMode,
  note: (message: string) => Divergence,
): Divergence | undefined {
  if (mode === "record") {
    return undefined;
  }
  const missing = replayGaps(cassette, consumedSeqs, { ignoreLlm: mode === "replay-hybrid" });
  if (missing.length === 0) {
    return undefined;
  }
  return note(formatReplayGap(missing));
}

function hybridVerdict(sameTools: boolean, sameFinalState: boolean): string {
  if (sameTools && sameFinalState) {
    return "The agent took the same tool trajectory and reached the same final state.";
  }
  if (sameTools && !sameFinalState) {
    return "The agent took the same tool trajectory and reached a different final state.";
  }
  if (!sameTools && sameFinalState) {
    return "The agent took a different tool trajectory and reached the same final state.";
  }
  return "The agent took a different tool trajectory and reached a different final state.";
}
