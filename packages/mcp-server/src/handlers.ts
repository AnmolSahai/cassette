import { readdir } from "node:fs/promises";
import path from "node:path";
import { readCassette, type Cassette, type Interaction } from "agent-cassette-core";
import {
  diffTrajectories,
  recordedUpstreamMs,
  resolveCassettePath,
  runCli,
  trajectoryOf,
  type ToolStep,
} from "agent-cassette";

import { assertNever } from "./assertNever.js";

const SKIP_DIRECTORIES = new Set(["node_modules", "dist", "coverage", ".git"]);
const MAX_DEPTH = 6;
const MAX_FILES = 100;
const OUTPUT_LIMIT = 8_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

export type RunMode = "record" | "replay" | "hybrid";
export type RunStatus = "pass" | "diverged" | "failed";

export interface ToolStepReport {
  seq: number;
  source: ToolStep["source"];
  name: string;
  arguments: unknown;
}

export interface TrajectoryReport {
  steps: ToolStepReport[];
  finalState: string | null;
}

export interface SessionReport {
  id: string;
  interactions: number;
  kinds: string[];
}

export interface ListedCassette {
  path: string;
  name?: string;
  interactions?: number;
  finalState?: string | null;
  error?: string;
}

export interface ListCassettesResult {
  dir: string;
  cassettes: ListedCassette[];
  truncated: boolean;
}

export interface InspectCassetteResult {
  path: string;
  name: string;
  version: number;
  recordedAt?: string;
  description?: string;
  interactions: number;
  recordedUpstreamMs: number;
  sessions: SessionReport[];
  trajectory: TrajectoryReport;
}

export interface DiffCassettesResult {
  same: boolean;
  sameTools: boolean;
  sameFinalState: boolean;
  text: string;
  left: { path: string; trajectory: TrajectoryReport };
  right: { path: string; trajectory: TrajectoryReport };
}

export interface RunCassetteInput {
  mode: RunMode;
  command: readonly string[];
  cassette?: string;
  cwd?: string;
  openaiUpstream?: string;
  anthropicUpstream?: string;
  mcpUpstream?: string;
  mcpTransport?: "stdio" | "streamable-http";
  mcpCommand?: string;
  mcpArgs?: readonly string[];
  mcpConfig?: string;
  fault?: readonly string[];
  description?: string;
  timeoutMs?: number;
}

export interface RunCassetteResult {
  status: RunStatus;
  exitCode: number;
  mode: RunMode;
  cassettePath: string;
  summary: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  trajectory: TrajectoryReport | null;
}

export async function listCassettes(dirInput?: string): Promise<ListCassettesResult> {
  const dir = path.resolve(dirInput ?? process.cwd());
  const found: string[] = [];
  let truncated = false;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || truncated) {
      return;
    }
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (found.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) {
          continue;
        }
        await walk(full, depth + 1);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".cassette.json")) {
        found.push(full);
      }
    }
  };
  await walk(dir, 0);
  found.sort();
  const cassettes: ListedCassette[] = [];
  for (const file of found) {
    try {
      const cassette = await readCassette(file);
      const trajectory = trajectoryReport(cassette);
      cassettes.push({
        path: file,
        name: cassette.name,
        interactions: cassette.interactions.length,
        finalState: trajectory.finalState,
      });
    } catch (error) {
      cassettes.push({ path: file, error: errorMessage(error) });
    }
  }
  return { dir, cassettes, truncated };
}

export async function inspectCassetteFile(fileInput: string): Promise<InspectCassetteResult> {
  const file = path.resolve(fileInput);
  const cassette = await readCassette(file);
  return inspectReport(file, cassette);
}

export async function diffCassetteFiles(leftInput: string, rightInput: string): Promise<DiffCassettesResult> {
  const leftPath = path.resolve(leftInput);
  const rightPath = path.resolve(rightInput);
  const [left, right] = await Promise.all([readCassette(leftPath), readCassette(rightPath)]);
  const diff = diffTrajectories(trajectoryOf(left), trajectoryOf(right));
  return {
    same: diff.same,
    sameTools: diff.sameTools,
    sameFinalState: diff.sameFinalState,
    text: diff.text,
    left: { path: leftPath, trajectory: trajectoryReport(left) },
    right: { path: rightPath, trajectory: trajectoryReport(right) },
  };
}

export async function runCassette(input: RunCassetteInput): Promise<RunCassetteResult> {
  if ((input.fault?.length ?? 0) > 0 && input.mode === "record") {
    throw new Error("fault is only valid for replay and hybrid.");
  }
  if (input.command.length === 0 || input.command.some((part) => part.length === 0)) {
    throw new Error("command must be a non-empty argv array. The first entry is the executable.");
  }
  for (const arg of input.mcpArgs ?? []) {
    if (arg.startsWith("-")) {
      throw new Error(`mcpArgs cannot start with "-". Received "${arg}". Put those flags in a wrapper script.`);
    }
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const cassettePath = resolveCassettePath(cwd, input.cassette, process.env["CASSETTE_PATH"], input.command);
  const argv = runArgv(input, cassettePath, cwd);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const result = await runCli(argv, { signal: controller.signal });
    const timedOut = controller.signal.aborted;
    const stdout = cap(result.stdout);
    const stderr = cap(timedOut ? `${result.stderr}\nTimed out after ${timeoutMs}ms.\n` : result.stderr);
    const status = timedOut ? "failed" : statusOf(result.exitCode, stderr.text);
    const trajectory = await readTrajectory(cassettePath);
    return {
      status,
      exitCode: result.exitCode,
      mode: input.mode,
      cassettePath,
      summary: summaryOf(status, input.mode, stderr.text, trajectory),
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated,
      trajectory,
    };
  } finally {
    clearTimeout(timer);
  }
}

function runArgv(input: RunCassetteInput, cassettePath: string, cwd: string): string[] {
  const args = [cliCommand(input.mode), "--cassette", cassettePath, "--cwd", cwd];
  switch (input.mode) {
    case "record":
      break;
    case "replay":
      args.push("--strict");
      break;
    case "hybrid":
      args.push("--hybrid");
      break;
    default:
      assertNever(input.mode);
  }
  if (input.openaiUpstream !== undefined) {
    args.push("--openai-upstream", input.openaiUpstream);
  }
  if (input.anthropicUpstream !== undefined) {
    args.push("--anthropic-upstream", input.anthropicUpstream);
  }
  if (input.mcpUpstream !== undefined) {
    args.push("--mcp-upstream", input.mcpUpstream);
  }
  if (input.mcpTransport !== undefined) {
    args.push("--mcp-transport", input.mcpTransport);
  }
  if (input.mcpCommand !== undefined) {
    args.push("--mcp-command", input.mcpCommand);
  }
  for (const arg of input.mcpArgs ?? []) {
    args.push("--mcp-arg", arg);
  }
  if (input.mcpConfig !== undefined) {
    args.push("--mcp-config", input.mcpConfig);
  }
  for (const spec of input.fault ?? []) {
    args.push("--fault", spec);
  }
  if (input.description !== undefined) {
    args.push("--description", input.description);
  }
  args.push("--", ...input.command);
  return args;
}

function cliCommand(mode: RunMode): "record" | "replay" {
  switch (mode) {
    case "record":
      return "record";
    case "replay":
    case "hybrid":
      return "replay";
    default:
      return assertNever(mode);
  }
}

function statusOf(exitCode: number, stderr: string): RunStatus {
  if (exitCode === 0) {
    return "pass";
  }
  if (
    stderr.includes("CASSETTE DIVERGED") ||
    stderr.includes("different tool trajectory") ||
    stderr.includes("different final state")
  ) {
    return "diverged";
  }
  return "failed";
}

function summaryOf(status: RunStatus, mode: RunMode, stderr: string, trajectory: TrajectoryReport | null): string {
  switch (status) {
    case "pass":
      if (mode === "record") {
        const count = trajectory?.steps.length ?? 0;
        return `recorded ${count} tool step${count === 1 ? "" : "s"}`;
      }
      if (mode === "hybrid") {
        return faultNote(stderr) ?? "same tool trajectory and final state";
      }
      return faultNote(stderr) ?? "replay matched";
    case "diverged":
      return firstUsefulLine(stderr) ?? "diverged";
    case "failed":
      return firstUsefulLine(stderr) ?? "command failed";
    default:
      return assertNever(status);
  }
}

function faultNote(stderr: string): string | undefined {
  const line = stderr
    .split("\n")
    .map((item) => item.trim())
    .find(
      (item) =>
        /^tool \S+ call \d+:/.test(item) ||
        / tool \S+ call \d+:/.test(item) ||
        /^llm call \d+:/.test(item) ||
        item.startsWith("no fault matched"),
    );
  if (line === undefined) {
    return undefined;
  }
  return `faults injected; ${line}`;
}

function firstUsefulLine(stderr: string): string | undefined {
  const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const interesting = lines.find(
    (line) =>
      line.startsWith("CASSETTE DIVERGED") ||
      line.includes("different tool trajectory") ||
      line.includes("different final state") ||
      line.startsWith("CASSETTE FAILED") ||
      line.startsWith("Timed out"),
  );
  return interesting ?? lines[lines.length - 1];
}

async function readTrajectory(file: string): Promise<TrajectoryReport | null> {
  try {
    return trajectoryReport(await readCassette(file));
  } catch {
    return null;
  }
}

function inspectReport(file: string, cassette: Cassette): InspectCassetteResult {
  const description = cassette.meta?.["description"];
  return {
    path: file,
    name: cassette.name,
    version: cassette.version,
    ...(cassette.recordedAt !== undefined ? { recordedAt: cassette.recordedAt } : {}),
    ...(description !== undefined ? { description } : {}),
    interactions: cassette.interactions.length,
    recordedUpstreamMs: recordedUpstreamMs(cassette),
    sessions: sessionsOf(cassette),
    trajectory: trajectoryReport(cassette),
  };
}

function trajectoryReport(cassette: Cassette): TrajectoryReport {
  const trajectory = trajectoryOf(cassette);
  return {
    steps: trajectory.steps.map((step) => ({
      seq: step.seq,
      source: step.source,
      name: step.name,
      arguments: step.arguments,
    })),
    finalState: trajectory.finalState ?? null,
  };
}

function sessionsOf(cassette: Cassette): SessionReport[] {
  const sessions = new Map<string, { interactions: number; kinds: Set<Interaction["kind"]> }>();
  for (const interaction of cassette.interactions) {
    const current = sessions.get(interaction.session.id) ?? { interactions: 0, kinds: new Set() };
    current.interactions += 1;
    current.kinds.add(interaction.kind);
    sessions.set(interaction.session.id, current);
  }
  return [...sessions.entries()].map(([id, value]) => ({
    id,
    interactions: value.interactions,
    kinds: [...value.kinds].sort(),
  }));
}

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_LIMIT) {
    return { text, truncated: false };
  }
  const half = Math.floor(OUTPUT_LIMIT / 2);
  return {
    text: `${text.slice(0, half)}\n…[truncated]…\n${text.slice(text.length - half)}`,
    truncated: true,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
