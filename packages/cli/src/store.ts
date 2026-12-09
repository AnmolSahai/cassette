import {
  createCassette,
  summarizeInteraction,
  type Cassette,
  type CassetteMode,
  type McpTransport,
} from "agent-cassette-core";

import { diffTrajectories, trajectoryOf } from "./trajectory.js";

export interface Divergence {
  message: string;
}

export interface FinishInput {
  consumed: readonly number[];
  live?: Cassette;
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
  private divergence: Divergence | undefined;
  private onDivergence: (() => void) | undefined;

  constructor(options: { mode: CassetteMode; cassette: Cassette; onDivergence?: () => void }) {
    this.mode = options.mode;
    this.cassette = options.cassette;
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
    const divergence = this.divergence ?? unconsumedDivergence(this.cassette, input.consumed, this.mode, (message) => this.diverge(message));
    if (this.mode !== "replay-hybrid" || input.live === undefined) {
      return divergence === undefined ? {} : { divergence };
    }
    const diff = diffTrajectories(trajectoryOf(this.cassette), trajectoryOf(input.live));
    const verdict = hybridVerdict(diff.sameTools, diff.sameFinalState);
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
  const consumed = new Set(consumedSeqs);
  const missing = cassette.interactions.filter((interaction) => {
    if (consumed.has(interaction.seq)) {
      return false;
    }
    if (interaction.kind === "mcp" && interaction.direction === "server-to-client") {
      return false;
    }
    if (mode === "replay-hybrid" && interaction.kind === "llm") {
      return false;
    }
    return true;
  });
  if (missing.length === 0) {
    return undefined;
  }
  const lines = missing.map((interaction) => `  seq ${interaction.seq}  ${summarizeInteraction(interaction)}`);
  return note(`Replay ended early. These recorded calls were not made:\n${lines.join("\n")}`);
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
