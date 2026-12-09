import { canonicalize, type Cassette, type Interaction, type LlmInteraction } from "agent-cassette-core";

import { assertNever, isPlainObject } from "./util.js";

export interface ToolStep {
  seq: number;
  source: "llm" | "mcp";
  name: string;
  arguments: unknown;
}

export interface Trajectory {
  steps: readonly ToolStep[];
  finalState: string | undefined;
}

export interface TrajectoryDiff {
  sameTools: boolean;
  sameFinalState: boolean;
  same: boolean;
  text: string;
}

export function trajectoryOf(cassette: Cassette): Trajectory {
  const steps: ToolStep[] = [];
  let finalState: string | undefined;
  for (const interaction of cassette.interactions) {
    if (interaction.kind === "llm") {
      const tools = llmToolSteps(interaction);
      steps.push(...tools);
      const text = assistantText(interaction);
      if (text !== undefined && tools.length === 0) {
        finalState = text;
      }
      continue;
    }
    if (interaction.kind === "mcp") {
      const step = mcpToolStep(interaction);
      if (step !== undefined) {
        steps.push(step);
      }
    }
  }
  return { steps, finalState };
}

export function recordedUpstreamMs(cassette: Cassette): number {
  return cassette.interactions.reduce((sum, interaction) => sum + interaction.timing.durationMs, 0);
}

export function diffTrajectories(left: Trajectory, right: Trajectory): TrajectoryDiff {
  // LLM and MCP frames share a file, so their seq order follows commit timing.
  // A model that returns two tool calls at once commits both LLM steps before
  // the tool calls, while a later run may alternate. Hybrid cares that each
  // side picked the same calls, not how those two lists were interleaved.
  const llm = diffStepList(stepsFrom(left, "llm"), stepsFrom(right, "llm"));
  const mcp = diffStepList(stepsFrom(left, "mcp"), stepsFrom(right, "mcp"));
  const toolDiffs = llm.diffs + mcp.diffs;
  const lines = ["tool trajectory", "llm", ...llm.lines, "mcp", ...mcp.lines, ""];
  lines.push("final state");
  const sameFinalState = left.finalState === right.finalState;
  if (sameFinalState) {
    lines.push("  same");
    lines.push(`  ${left.finalState ?? "(none)"}`);
  } else {
    lines.push(`  - ${left.finalState ?? "(none)"}`);
    lines.push(`  + ${right.finalState ?? "(none)"}`);
  }
  const sameTools = toolDiffs === 0;
  const same = sameTools && sameFinalState;
  lines.push("");
  lines.push(same ? "no differences" : differenceSummary(toolDiffs, sameFinalState));
  return {
    sameTools,
    sameFinalState,
    same,
    text: lines.join("\n"),
  };
}

export function formatInspect(file: string, cassette: Cassette): string {
  const trajectory = trajectoryOf(cassette);
  const sessions = new Map<string, number>();
  for (const interaction of cassette.interactions) {
    sessions.set(interaction.session.id, (sessions.get(interaction.session.id) ?? 0) + 1);
  }
  const lines = [
    file,
    `  name: ${cassette.name}`,
    `  version: ${cassette.version}`,
    `  interactions: ${cassette.interactions.length}`,
    `  recorded upstream time: ${recordedUpstreamMs(cassette)}ms`,
    "  sessions:",
  ];
  if (sessions.size === 0) {
    lines.push("    (none)");
  }
  for (const [id, count] of sessions) {
    lines.push(`    ${id}  ${count} interaction${count === 1 ? "" : "s"}`);
  }
  lines.push("");
  lines.push(formatTrajectory(trajectory));
  if (cassette.meta?.["description"] !== undefined) {
    lines.push("");
    lines.push(`description: ${cassette.meta["description"]}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatTrajectory(trajectory: Trajectory): string {
  const lines = ["tool trajectory"];
  if (trajectory.steps.length === 0) {
    lines.push("  (no tool calls)");
  }
  for (const [index, step] of trajectory.steps.entries()) {
    lines.push(`  ${index + 1}. ${formatStep(step)}`);
  }
  lines.push("");
  lines.push("final state");
  lines.push(`  ${trajectory.finalState ?? "(none)"}`);
  return lines.join("\n");
}

export function formatCassetteDiff(leftPath: string, rightPath: string, left: Cassette, right: Cassette): TrajectoryDiff {
  const diff = diffTrajectories(trajectoryOf(left), trajectoryOf(right));
  return {
    ...diff,
    text: `${leftPath}\n${rightPath}\n\n${diff.text}\n`,
  };
}

export function focusOf(interaction: Interaction): unknown {
  switch (interaction.kind) {
    case "llm":
    case "http":
      return {
        method: interaction.request.method,
        url: interaction.request.url,
        body: interaction.request.body ?? null,
      };
    case "mcp":
      return {
        method: interaction.message.method,
        params: interaction.message.params ?? null,
      };
    default:
      return assertNever(interaction);
  }
}

function llmToolSteps(interaction: LlmInteraction): ToolStep[] {
  const body = interaction.response?.body;
  if (!isPlainObject(body)) {
    return [];
  }
  const steps: ToolStep[] = [];
  const choices = body["choices"];
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isPlainObject(choice) || !isPlainObject(choice["message"])) {
        continue;
      }
      const calls = choice["message"]["tool_calls"];
      if (!Array.isArray(calls)) {
        continue;
      }
      for (const call of calls) {
        if (!isPlainObject(call) || !isPlainObject(call["function"])) {
          continue;
        }
        const name = call["function"]["name"];
        if (typeof name !== "string") {
          continue;
        }
        steps.push({
          seq: interaction.seq,
          source: "llm",
          name,
          arguments: parseMaybeJson(call["function"]["arguments"]),
        });
      }
    }
  }
  const content = body["content"];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isPlainObject(block) || block["type"] !== "tool_use" || typeof block["name"] !== "string") {
        continue;
      }
      steps.push({
        seq: interaction.seq,
        source: "llm",
        name: block["name"],
        arguments: block["input"] ?? null,
      });
    }
  }
  return steps;
}

function assistantText(interaction: LlmInteraction): string | undefined {
  const body = interaction.response?.body;
  if (!isPlainObject(body)) {
    return undefined;
  }
  const texts: string[] = [];
  const choices = body["choices"];
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isPlainObject(choice) || !isPlainObject(choice["message"])) {
        continue;
      }
      const content = choice["message"]["content"];
      if (typeof content === "string" && content.length > 0) {
        texts.push(content);
      }
    }
  }
  const content = body["content"];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isPlainObject(block) && block["type"] === "text" && typeof block["text"] === "string" && block["text"].length > 0) {
        texts.push(block["text"]);
      }
    }
  }
  if (texts.length === 0) {
    return undefined;
  }
  return texts.join("\n");
}

function mcpToolStep(interaction: Extract<Interaction, { kind: "mcp" }>): ToolStep | undefined {
  if (interaction.direction !== "client-to-server" || interaction.message.method !== "tools/call") {
    return undefined;
  }
  const params = interaction.message.params;
  if (!isPlainObject(params) || typeof params["name"] !== "string") {
    return undefined;
  }
  return {
    seq: interaction.seq,
    source: "mcp",
    name: params["name"],
    arguments: params["arguments"] ?? null,
  };
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return value ?? null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function stepsFrom(trajectory: Trajectory, source: ToolStep["source"]): ToolStep[] {
  return trajectory.steps.filter((step) => step.source === source);
}

function diffStepList(left: readonly ToolStep[], right: readonly ToolStep[]): { diffs: number; lines: string[] } {
  const lines: string[] = [];
  const count = Math.max(left.length, right.length);
  let diffs = 0;
  if (count === 0) {
    lines.push("  (no tool calls)");
    return { diffs, lines };
  }
  for (let index = 0; index < count; index += 1) {
    const before = left[index];
    const after = right[index];
    if (before !== undefined && after !== undefined && sameStep(before, after)) {
      lines.push(`  ${index + 1} same  ${formatStep(before)}`);
      continue;
    }
    diffs += 1;
    if (before !== undefined) {
      lines.push(`  ${index + 1} - ${formatStep(before)}`);
    }
    if (after !== undefined) {
      lines.push(`  ${index + 1} + ${formatStep(after)}`);
    }
  }
  return { diffs, lines };
}

function sameStep(left: ToolStep, right: ToolStep): boolean {
  return (
    left.source === right.source &&
    left.name === right.name &&
    canonicalize(left.arguments) === canonicalize(right.arguments)
  );
}

function formatStep(step: ToolStep): string {
  return `${step.source} ${step.name} ${canonicalize(step.arguments)}`;
}

function differenceSummary(toolDiffs: number, sameFinalState: boolean): string {
  const parts: string[] = [];
  if (toolDiffs > 0) {
    parts.push(`${toolDiffs} tool step${toolDiffs === 1 ? "" : "s"}`);
  }
  if (!sameFinalState) {
    parts.push("final state");
  }
  return `different: ${parts.join(", ")}`;
}
