import {
  canonicalize,
  diffFields,
  type Cassette,
  type Interaction,
  type LlmInteraction,
} from "agent-cassette-core";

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

/** How hybrid replay and `cassette diff` compare two tool trajectories. */
export interface HybridReplayOptions {
  /** `exact` compares names and arguments. `tools` compares names only. */
  match?: "exact" | "tools";
  /** `tool` ignores every argument. `tool.path` ignores one field. Dots after the first are part of the path. */
  ignoreArgs?: readonly string[];
  /** Consecutive read-only calls compare as a set. */
  unorderedReads?: boolean;
  /** Tool names treated as read-only, in addition to `tools/list` annotations. */
  readOnly?: readonly string[];
  /** Color `+` and `-` lines. Off unless a terminal asks for it. */
  color?: boolean;
}

interface IgnoreArg {
  tool: string;
  path?: string;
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

export function diffTrajectories(
  left: Trajectory,
  right: Trajectory,
  options: HybridReplayOptions = {},
): TrajectoryDiff {
  return diffPrepared(left, right, options, undefined);
}

export function diffCassettes(left: Cassette, right: Cassette, options: HybridReplayOptions = {}): TrajectoryDiff {
  const readOnly = readOnlyTools([left, right], options.readOnly ?? []);
  return diffPrepared(trajectoryOf(left), trajectoryOf(right), { ...options, readOnly: [...readOnly] }, {
    left,
    right,
  });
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

export function formatCassetteDiff(
  leftPath: string,
  rightPath: string,
  left: Cassette,
  right: Cassette,
  options: HybridReplayOptions = {},
): TrajectoryDiff {
  const diff = diffCassettes(left, right, options);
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

function diffPrepared(
  left: Trajectory,
  right: Trajectory,
  options: HybridReplayOptions,
  usage: { left: Cassette; right: Cassette } | undefined,
): TrajectoryDiff {
  // LLM and MCP frames share a file, so their seq order follows commit timing.
  // A model that returns two tool calls at once commits both LLM steps before
  // the tool calls, while a later run may alternate. Hybrid cares that each
  // side picked the same calls, not how those two lists were interleaved.
  const policy = resolvePolicy(options);
  const llm = diffStepList(stepsFrom(left, "llm"), stepsFrom(right, "llm"), policy);
  const mcp = diffStepList(stepsFrom(left, "mcp"), stepsFrom(right, "mcp"), policy);
  const toolDiffs = llm.diffs + mcp.diffs;
  const lines = ["tool trajectory", "llm", ...llm.lines, "mcp", ...mcp.lines, ""];
  lines.push("final state");
  const sameFinalState = left.finalState === right.finalState;
  if (sameFinalState) {
    lines.push("  same");
    lines.push(`  ${left.finalState ?? "(none)"}`);
  } else {
    lines.push(paint(`  - ${left.finalState ?? "(none)"}`, "red", policy.color));
    lines.push(paint(`  + ${right.finalState ?? "(none)"}`, "green", policy.color));
  }
  if (usage !== undefined) {
    const tokens = formatUsage(usage.left, usage.right);
    if (tokens !== undefined) {
      lines.push("");
      lines.push(tokens);
    }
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

interface Policy {
  match: "exact" | "tools";
  ignore: readonly IgnoreArg[];
  unorderedReads: boolean;
  readOnly: ReadonlySet<string>;
  color: boolean;
}

interface Comparable {
  step: ToolStep;
  args: unknown;
  ignored: boolean;
  readOnly: boolean;
}

function resolvePolicy(options: HybridReplayOptions): Policy {
  const match = options.match ?? "exact";
  switch (match) {
    case "exact":
    case "tools":
      break;
    default:
      assertNever(match);
  }
  return {
    match,
    ignore: (options.ignoreArgs ?? []).flatMap(parseIgnoreArg),
    unorderedReads: options.unorderedReads === true,
    readOnly: new Set(options.readOnly ?? []),
    color: options.color === true,
  };
}

function parseIgnoreArg(entry: string): IgnoreArg[] {
  const trimmed = entry.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const dot = trimmed.indexOf(".");
  if (dot === -1) {
    return [{ tool: trimmed }];
  }
  const tool = trimmed.slice(0, dot);
  const path = trimmed.slice(dot + 1);
  if (tool.length === 0 || path.length === 0) {
    return [];
  }
  return [{ tool, path }];
}

function diffStepList(
  left: readonly ToolStep[],
  right: readonly ToolStep[],
  policy: Policy,
): { diffs: number; lines: string[] } {
  const leftGroups = segment(left.map((step) => comparable(step, policy)), policy.unorderedReads);
  const rightGroups = segment(right.map((step) => comparable(step, policy)), policy.unorderedReads);
  const lines: string[] = [];
  const count = Math.max(leftGroups.length, rightGroups.length);
  let diffs = 0;
  let index = 1;
  if (count === 0) {
    lines.push("  (no tool calls)");
    return { diffs, lines };
  }
  for (let group = 0; group < count; group += 1) {
    const before = leftGroups[group] ?? [];
    const after = rightGroups[group] ?? [];
    const rendered = diffGroup(before, after, index, policy.color);
    diffs += rendered.diffs;
    lines.push(...rendered.lines);
    index = rendered.nextIndex;
  }
  return { diffs, lines };
}

function diffGroup(
  left: readonly Comparable[],
  right: readonly Comparable[],
  startIndex: number,
  color: boolean,
): { diffs: number; lines: string[]; nextIndex: number } {
  if (left.length > 1 || right.length > 1) {
    return diffMultiset(left, right, startIndex, color);
  }
  return diffPair(left[0], right[0], startIndex, color);
}

function diffMultiset(
  left: readonly Comparable[],
  right: readonly Comparable[],
  startIndex: number,
  color: boolean,
): { diffs: number; lines: string[]; nextIndex: number } {
  const used = new Set<number>();
  const lines: string[] = [];
  let diffs = 0;
  let index = startIndex;
  for (const step of left) {
    const matchAt = right.findIndex((candidate, candidateIndex) => !used.has(candidateIndex) && sameComparable(step, candidate));
    if (matchAt === -1) {
      diffs += 1;
      lines.push(paint(`  ${index} - ${formatStep(step.step)}`, "red", color));
    } else {
      used.add(matchAt);
      lines.push(paint(`  ${index} same  ${formatStep(step.step)}`, "dim", color));
    }
    index += 1;
  }
  for (const [candidateIndex, step] of right.entries()) {
    if (used.has(candidateIndex)) {
      continue;
    }
    diffs += 1;
    lines.push(paint(`  ${index} + ${formatStep(step.step)}`, "green", color));
    index += 1;
  }
  return { diffs, lines, nextIndex: index };
}

function diffPair(
  left: Comparable | undefined,
  right: Comparable | undefined,
  index: number,
  color: boolean,
): { diffs: number; lines: string[]; nextIndex: number } {
  const lines: string[] = [];
  if (left !== undefined && right !== undefined && sameComparable(left, right)) {
    lines.push(paint(`  ${index} same  ${formatStep(left.step)}`, "dim", color));
    return { diffs: 0, lines, nextIndex: index + 1 };
  }
  let diffs = 0;
  if (left !== undefined) {
    diffs += 1;
    lines.push(paint(`  ${index} - ${formatStep(left.step)}`, "red", color));
  }
  if (left !== undefined && right !== undefined && left.step.name === right.step.name && left.step.source === right.step.source) {
    const diff = diffFields(left.ignored ? null : left.args, right.ignored ? null : right.args);
    if (diff.text.length > 0) {
      lines.push(indentDiff(diff.text, color));
    }
  }
  if (right !== undefined) {
    if (left === undefined) {
      diffs += 1;
    }
    lines.push(paint(`  ${index} + ${formatStep(right.step)}`, "green", color));
  }
  return { diffs: diffs > 0 ? 1 : 0, lines, nextIndex: index + 1 };
}

function comparable(step: ToolStep, policy: Policy): Comparable {
  const rules = policy.ignore.filter((rule) => rule.tool === step.name);
  const ignored = policy.match === "tools" || rules.some((rule) => rule.path === undefined);
  return {
    step,
    args: ignored ? null : stripArgs(step.arguments, rules),
    ignored,
    readOnly: policy.readOnly.has(step.name),
  };
}

function stripArgs(args: unknown, rules: readonly IgnoreArg[]): unknown {
  if (!isPlainObject(args)) {
    return args;
  }
  const copy = structuredClone(args);
  for (const rule of rules) {
    if (rule.path !== undefined) {
      deletePath(copy, rule.path.split("."));
    }
  }
  return copy;
}

function deletePath(value: Record<string, unknown>, parts: readonly string[]): void {
  const [head, ...rest] = parts;
  if (head === undefined) {
    return;
  }
  if (rest.length === 0) {
    delete value[head];
    return;
  }
  const child = value[head];
  if (isPlainObject(child)) {
    deletePath(child, rest);
  }
}

function segment(steps: readonly Comparable[], unordered: boolean): Comparable[][] {
  if (!unordered) {
    return steps.map((step) => [step]);
  }
  const groups: Comparable[][] = [];
  let buffer: Comparable[] = [];
  const flush = (): void => {
    if (buffer.length > 0) {
      groups.push(buffer);
      buffer = [];
    }
  };
  for (const step of steps) {
    if (step.readOnly) {
      buffer.push(step);
      continue;
    }
    flush();
    groups.push([step]);
  }
  flush();
  return groups;
}

function sameComparable(left: Comparable, right: Comparable): boolean {
  if (left.step.source !== right.step.source || left.step.name !== right.step.name) {
    return false;
  }
  if (left.ignored && right.ignored) {
    return true;
  }
  return canonicalize(left.args) === canonicalize(right.args);
}

function readOnlyTools(cassettes: readonly Cassette[], extra: readonly string[]): Set<string> {
  const names = new Set(extra);
  for (const cassette of cassettes) {
    for (const interaction of cassette.interactions) {
      if (interaction.kind !== "mcp" || interaction.direction !== "client-to-server") {
        continue;
      }
      if (interaction.message.method !== "tools/list") {
        continue;
      }
      const response = interaction.response;
      if (response === undefined || !("result" in response) || !isPlainObject(response.result)) {
        continue;
      }
      const tools = response.result["tools"];
      if (!Array.isArray(tools)) {
        continue;
      }
      for (const tool of tools) {
        if (!isPlainObject(tool) || typeof tool["name"] !== "string") {
          continue;
        }
        const annotations = tool["annotations"];
        if (isPlainObject(annotations) && annotations["readOnlyHint"] === true) {
          names.add(tool["name"]);
        }
      }
    }
  }
  return names;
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

function paint(text: string, tone: "red" | "green" | "dim", enabled: boolean): string {
  if (!enabled) {
    return text;
  }
  const code = tone === "red" ? "31" : tone === "green" ? "32" : "2";
  return `\u001b[${code}m${text}\u001b[0m`;
}

function indentDiff(text: string, color: boolean): string {
  return text
    .split("\n")
    .map((line) => {
      const padded = `    ${line}`;
      if (line.startsWith("  - ")) {
        return paint(padded, "red", color);
      }
      if (line.startsWith("  + ")) {
        return paint(padded, "green", color);
      }
      return padded;
    })
    .join("\n");
}

interface TokenTotals {
  input: number;
  output: number;
  hasUsage: boolean;
}

interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-3-5-haiku-latest": { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  "claude-3-5-haiku-20241022": { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
};

function formatUsage(left: Cassette, right: Cassette): string | undefined {
  const leftTokens = tokenTotals(left);
  const rightTokens = tokenTotals(right);
  if (!leftTokens.hasUsage && !rightTokens.hasUsage) {
    return undefined;
  }
  const lines = [
    "tokens",
    `  input  ${leftTokens.input} -> ${rightTokens.input}  (${formatSigned(rightTokens.input - leftTokens.input)})`,
    `  output ${leftTokens.output} -> ${rightTokens.output}  (${formatSigned(rightTokens.output - leftTokens.output)})`,
  ];
  const leftCost = costOf(left);
  const rightCost = costOf(right);
  if (leftCost !== undefined && rightCost !== undefined) {
    lines.push("cost");
    lines.push(`  ${formatUsd(leftCost)} -> ${formatUsd(rightCost)}  (${formatUsdDelta(rightCost - leftCost)})`);
  }
  return lines.join("\n");
}

function tokenTotals(cassette: Cassette): TokenTotals {
  const totals = { input: 0, output: 0, hasUsage: false };
  for (const interaction of cassette.interactions) {
    const usage = usageOf(interaction);
    if (usage === undefined) {
      continue;
    }
    totals.hasUsage = true;
    totals.input += usage.input;
    totals.output += usage.output;
  }
  return totals;
}

function costOf(cassette: Cassette): number | undefined {
  let total = 0;
  let priced = false;
  for (const interaction of cassette.interactions) {
    if (interaction.kind !== "llm") {
      continue;
    }
    const usage = usageOf(interaction);
    const model = modelOf(interaction);
    const price = model === undefined ? undefined : MODEL_PRICES[model];
    if (usage === undefined || price === undefined) {
      continue;
    }
    priced = true;
    total +=
      (usage.input * price.input +
        usage.output * price.output +
        usage.cacheRead * price.cacheRead +
        usage.cacheWrite * price.cacheWrite) /
      1_000_000;
  }
  if (!priced) {
    return undefined;
  }
  return Math.round(total * 1_000_000) / 1_000_000;
}

function modelOf(interaction: Interaction): string | undefined {
  if (interaction.kind !== "llm" || !isPlainObject(interaction.request.body)) {
    return undefined;
  }
  const model = interaction.request.body["model"];
  return typeof model === "string" && model.length > 0 ? model : undefined;
}

function usageOf(interaction: Interaction): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  if (interaction.kind !== "llm" || !isPlainObject(interaction.response?.body)) {
    return undefined;
  }
  const usage = interaction.response.body["usage"];
  if (!isPlainObject(usage)) {
    return undefined;
  }
  return {
    input: numberField(usage, "input_tokens", "prompt_tokens"),
    output: numberField(usage, "output_tokens", "completion_tokens"),
    cacheRead: numberField(usage, "cache_read_input_tokens"),
    cacheWrite: numberField(usage, "cache_creation_input_tokens"),
  };
}

function numberField(record: Record<string, unknown>, primary: string, fallback?: string): number {
  const value = record[primary];
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (fallback === undefined) {
    return 0;
  }
  const alternate = record[fallback];
  return typeof alternate === "number" && Number.isFinite(alternate) ? alternate : 0;
}

function formatSigned(value: number): string {
  if (value > 0) {
    return `+${value}`;
  }
  return String(value);
}

function formatUsd(value: number): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(6)}`;
}

function formatUsdDelta(value: number): string {
  if (value === 0) {
    return "$0.000000";
  }
  const sign = value > 0 ? "+" : "-";
  return `${sign}$${Math.abs(value).toFixed(6)}`;
}
