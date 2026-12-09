import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { diffCassettes, openSession, pushProcessEnv, readMcpConfig, trajectoryOf, type CassetteMode } from "agent-cassette";
import { readCassette } from "agent-cassette-core";
import { metricsFromFile } from "../../benchmarks/src/metrics.js";
import { findSecrets, scrubSecrets } from "../../benchmarks/src/secrets.js";

import { runTask } from "./agent.js";
import { hasParallelToolUse, sessionIds } from "./inspect.js";
import { SERVER_NAMES, prioritySumRevised, tasks, type Task } from "./tasks.js";

const exampleDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(exampleDir, "../..");
const cassetteDir = path.join(exampleDir, "cassettes");
const resultsDir = path.join(exampleDir, "results");
const mcpPath = path.join(exampleDir, "mcp.json");
const liveConfigPath = path.join(exampleDir, ".mcp-live.json");
const resultsPath = path.join(resultsDir, "live.json");
const diffPath = path.join(resultsDir, "prompt-diff.txt");
const LIVE_RUNS = 3;
const SPEND_LIMIT_USD = 1.75;

interface RecordedCase {
  id: string;
  title: string;
  provider: Task["provider"];
  model: string;
  liveWallMs: number;
  toolCalls: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedUsd: number;
  priceKnown: boolean;
  answer: string;
  parallel: boolean;
  sessions: string[];
}

interface LaterComparison {
  id: string;
  run: number;
  sameTools: boolean;
  sameFinalState: boolean;
  liveWallMs: number;
  answer: string;
}

interface ReplayTiming {
  wallMs: number;
  cases: { id: string; replayMs: number }[];
}

interface Report {
  generatedAt: string;
  liveRuns: number;
  cases: readonly RecordedCase[];
  laterRuns: readonly LaterComparison[];
  promptChange: {
    id: string;
    model: string;
    estimatedUsd: number;
    inputTokens: number;
    outputTokens: number;
    toolCalls: number;
    answer: string;
    diffFile: string;
  };
  replay: ReplayTiming;
  totals: {
    cases: number;
    liveWallMsRun1: number;
    liveWallMsRuns: number[];
    recordedCostUsdRun1: number;
    promptChangeUsd: number;
    totalLiveSpendUsd: number;
    replayWallMs: number;
    replayUsd: number;
    trajectoryDifferences: number;
    answerDifferences: number;
    casesWithTrajectoryDifference: number;
    casesWithAnswerDifference: number;
    comparisons: number;
    replayPasses: number;
    replayDifferences: number;
  };
}

async function main(): Promise<void> {
  const recorded =
    tasks.every((task) => existsSync(path.join(cassetteDir, `${task.id}.cassette.json`))) &&
    existsSync(path.join(cassetteDir, `${prioritySumRevised.id}.cassette.json`));
  if (recorded && process.env["REALISTIC_RERECORD"] !== "1") {
    const replay = await timeVitest();
    process.stdout.write(
      `Cassettes are already recorded. Strict replay wall ${replay.wallMs}ms across ${replay.cases.length} cases. $0.\n`,
    );
    return;
  }
  assertRecordNode();
  await mkdir(cassetteDir, { recursive: true });
  await mkdir(resultsDir, { recursive: true });

  let spent = 0;
  const run1: RecordedCase[] = [];
  for (const task of tasks) {
    assertBudget(spent);
    const recordedCase = await recordTask(task, cassetteDir);
    spent = sumUsd([spent, recordedCase.estimatedUsd]);
    run1.push(recordedCase);
    logCase("run 1", recordedCase, spent);
    assertContract(task, recordedCase);
  }
  assertShowcase(run1);
  const projected = sumUsd([spent, spent, spent, 0.05]);
  if (projected > 1.9) {
    throw new Error(
      `Stopping before live runs 2 and 3. Run 1 cost $${spent.toFixed(6)}. Three runs plus the prompt-change recording would project past $1.90.`,
    );
  }

  const later: LaterComparison[] = [];
  const liveWallRuns = [sum(run1.map((item) => item.liveWallMs))];
  for (let run = 2; run <= LIVE_RUNS; run += 1) {
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-realistic-"));
    const walls: number[] = [];
    for (const task of tasks) {
      assertBudget(spent);
      const recordedCase = await recordTask(task, dir);
      spent = sumUsd([spent, recordedCase.estimatedUsd]);
      walls.push(recordedCase.liveWallMs);
      logCase(`run ${run}`, recordedCase, spent);
      const baseline = await readCassette(path.join(cassetteDir, `${task.id}.cassette.json`));
      const next = await readCassette(path.join(dir, `${task.id}.cassette.json`));
      const diff = diffCassettes(baseline, next);
      later.push({
        id: task.id,
        run,
        sameTools: diff.sameTools,
        sameFinalState: diff.sameFinalState,
        liveWallMs: recordedCase.liveWallMs,
        answer: recordedCase.answer,
      });
      if (!diff.same) {
        process.stdout.write(`${task.id} run ${run} diverged from run 1.\n${diff.text}\n`);
      }
    }
    liveWallRuns.push(sum(walls));
  }

  assertBudget(spent);
  const revised = await recordTask(prioritySumRevised, cassetteDir);
  spent = sumUsd([spent, revised.estimatedUsd]);
  logCase("prompt change", revised, spent);
  const diffText = await cliDiff(
    path.join(cassetteDir, "priority-sum.cassette.json"),
    path.join(cassetteDir, `${prioritySumRevised.id}.cassette.json`),
  );
  await writeFile(diffPath, diffText.endsWith("\n") ? diffText : `${diffText}\n`);

  const replay = await timeVitest();
  const determinism = await replayDeterminism();
  const body = buildReport(run1, later, liveWallRuns, revised, replay, determinism, spent);
  await writeFile(resultsPath, `${JSON.stringify(body, null, 2)}\n`);
  await scanOutputs();
  await writeSummary(body);
  process.stdout.write(`${JSON.stringify(body.totals, null, 2)}\n`);
}

/**
 * Same proxy setup as `withCassette`, without importing Vitest. `measure.ts`
 * runs under tsx, and importing the Vitest adapter outside `vitest` throws.
 */
async function runUnderCassette<T>(
  task: Task,
  dir: string,
  mode: CassetteMode,
  mcpConfig: string,
  fn: () => Promise<T>,
): Promise<T> {
  const mcpConfigPath = path.resolve(mcpConfig);
  const session = await openSession({
    mode,
    cassettePath: path.join(dir, `${task.id}.cassette.json`),
    mcpServers: await readMcpConfig(mcpConfigPath),
    mcpConfigDirectory: path.dirname(mcpConfigPath),
    mcpConfigOut: path.join(dir, ".cassette", "mcp.json"),
    description: task.title,
  });
  const restore = pushProcessEnv(session.env);
  let closed = false;
  const finish = async (status: number) => {
    if (closed) {
      return undefined;
    }
    closed = true;
    return session.close(status, { write: mode === "record", allowEmpty: true });
  };
  try {
    const result = await fn();
    const report = await finish(0);
    if (report !== undefined && report.exitCode !== 0) {
      throw new Error(report.stderr.trim() || `${task.id} cassette session failed.`);
    }
    return result;
  } catch (error) {
    const report = await finish(1);
    if (report?.divergence !== undefined || report?.hybridSame === false) {
      throw new Error(report.stderr.trim(), { cause: error });
    }
    throw error;
  } finally {
    restore();
  }
}

async function recordTask(task: Task, dir: string): Promise<RecordedCase> {
  const memoryRoot = await mkdtemp(path.join(tmpdir(), "cassette-realistic-memory-"));
  const memoryFile = path.join(memoryRoot, "graph.jsonl");
  await writeLiveConfig(memoryFile);
  const started = performance.now();
  const result = await runUnderCassette(task, dir, "record", liveConfigPath, () => runTask(task));
  const liveWallMs = Math.round(performance.now() - started);
  const file = path.join(dir, `${task.id}.cassette.json`);
  const metrics = await metricsFromFile(file, task.model);
  const cassette = await readCassette(file);
  return {
    id: task.id,
    title: task.title,
    provider: task.provider,
    model: task.model,
    liveWallMs,
    toolCalls: metrics.toolCalls,
    llmCalls: metrics.llmCalls,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    cacheWriteTokens: metrics.cacheWriteTokens,
    estimatedUsd: metrics.estimatedUsd,
    priceKnown: metrics.priceKnown,
    answer: result.answer,
    parallel: hasParallelToolUse(cassette),
    sessions: sessionIds(cassette),
  };
}

function assertContract(task: Task, recorded: RecordedCase): void {
  if (!recorded.priceKnown) {
    throw new Error(`${task.id} used ${recorded.model}, which has no list price in the benchmark table.`);
  }
  if (!recorded.answer.includes("FINAL")) {
    throw new Error(`${task.id} answer did not contain FINAL: ${recorded.answer}`);
  }
  if (recorded.toolCalls < task.minToolCalls) {
    throw new Error(`${task.id} made ${recorded.toolCalls} tool calls. The runbook asks for at least ${task.minToolCalls}.`);
  }
}

function assertShowcase(run1: readonly RecordedCase[]): void {
  const triage = run1.find((item) => item.id === "triage-login");
  if (triage === undefined) {
    throw new Error("triage-login was not recorded.");
  }
  if (triage.toolCalls < 8 || triage.toolCalls > 15) {
    throw new Error(`triage-login made ${triage.toolCalls} tool calls. The showcase needs 8 to 15.`);
  }
  const sessions = [...triage.sessions].sort().join(",");
  if (sessions !== [...SERVER_NAMES].sort().join(",")) {
    throw new Error(`triage-login sessions were ${triage.sessions.join(", ")}.`);
  }
  if (!run1.some((item) => item.parallel)) {
    throw new Error("No live run returned two tool calls in one model response.");
  }
}

function buildReport(
  run1: readonly RecordedCase[],
  later: readonly LaterComparison[],
  liveWallRuns: readonly number[],
  revised: RecordedCase,
  replay: ReplayTiming,
  determinism: { passes: number; differences: number },
  spent: number,
): Report {
  const trajectoryDifferences = later.filter((item) => !item.sameTools).length;
  const answerDifferences = later.filter((item) => !item.sameFinalState).length;
  return {
    generatedAt: new Date().toISOString(),
    liveRuns: LIVE_RUNS,
    cases: run1,
    laterRuns: later,
    promptChange: {
      id: revised.id,
      model: revised.model,
      estimatedUsd: revised.estimatedUsd,
      inputTokens: revised.inputTokens,
      outputTokens: revised.outputTokens,
      toolCalls: revised.toolCalls,
      answer: revised.answer,
      diffFile: "examples/realistic-suite/results/prompt-diff.txt",
    },
    replay,
    totals: {
      cases: run1.length,
      liveWallMsRun1: liveWallRuns[0] ?? 0,
      liveWallMsRuns: [...liveWallRuns],
      recordedCostUsdRun1: sumUsd(run1.map((item) => item.estimatedUsd)),
      promptChangeUsd: revised.estimatedUsd,
      totalLiveSpendUsd: spent,
      replayWallMs: replay.wallMs,
      replayUsd: 0,
      trajectoryDifferences,
      answerDifferences,
      casesWithTrajectoryDifference: new Set(later.filter((item) => !item.sameTools).map((item) => item.id)).size,
      casesWithAnswerDifference: new Set(later.filter((item) => !item.sameFinalState).map((item) => item.id)).size,
      comparisons: later.length,
      replayPasses: determinism.passes + tasks.length,
      replayDifferences: determinism.differences,
    },
  };
}

async function replayDeterminism(): Promise<{ passes: number; differences: number }> {
  let differences = 0;
  let passes = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    for (const task of tasks) {
      const file = path.join(cassetteDir, `${task.id}.cassette.json`);
      const expected = trajectoryOf(await readCassette(file)).finalState;
      const result = await runUnderCassette(task, cassetteDir, "replay-strict", mcpPath, () => runTask(task));
      passes += 1;
      if (result.answer !== expected) {
        differences += 1;
        process.stdout.write(`replay pass ${pass + 2} ${task.id} answer differed.\n`);
      }
    }
  }
  return { passes, differences };
}

async function timeVitest(): Promise<ReplayTiming> {
  const timingFile = path.join(tmpdir(), `cassette-realistic-timing-${process.pid}.jsonl`);
  await writeFile(timingFile, "");
  const output = await runCommand("pnpm", ["exec", "vitest", "run", "examples/realistic-suite/suite.test.ts"], {
    REALISTIC_TIMING_FILE: timingFile,
  });
  const text = await readFile(timingFile, "utf8");
  await rm(timingFile, { force: true });
  if (output.code !== 0) {
    throw new Error(`Vitest replay failed.\n${output.stdout}\n${output.stderr}`);
  }
  const cases: { id: string; replayMs: number }[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed) || typeof parsed["id"] !== "string" || typeof parsed["replayMs"] !== "number") {
      throw new Error(`Bad timing line: ${line}`);
    }
    cases.push({ id: parsed["id"], replayMs: parsed["replayMs"] });
  }
  if (cases.length !== tasks.length) {
    throw new Error(`Vitest timed ${cases.length} cases. Expected ${tasks.length}.`);
  }
  return { wallMs: sum(cases.map((item) => item.replayMs)), cases };
}

async function cliDiff(left: string, right: string): Promise<string> {
  const bin = path.join(repoRoot, "packages/cli/dist/bin.js");
  const output = await runCommand(process.execPath, [bin, "diff", "--no-color", left, right], {});
  if (output.stdout.trim().length === 0) {
    throw new Error(`cassette diff produced no output (exit ${output.code}).\n${output.stderr}`);
  }
  if (!output.stdout.includes("different")) {
    throw new Error(`cassette diff did not report a difference.\n${output.stdout}`);
  }
  return output.stdout;
}

async function writeLiveConfig(memoryFile: string): Promise<void> {
  const parsed: unknown = JSON.parse(await readFile(mcpPath, "utf8"));
  if (!isRecord(parsed) || !isRecord(parsed["mcpServers"]) || !isRecord(parsed["mcpServers"]["memory"])) {
    throw new Error("mcp.json is missing the memory server.");
  }
  parsed["mcpServers"]["memory"]["env"] = { MEMORY_FILE_PATH: memoryFile };
  await writeFile(liveConfigPath, `${JSON.stringify(parsed, null, 2)}\n`);
}

function assertRecordNode(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`Recording the reference servers needs Node 22 or newer. This process is ${process.version}.`);
  }
}

function assertBudget(spent: number): void {
  if (spent > SPEND_LIMIT_USD) {
    throw new Error(`Stopping: estimated spend $${spent.toFixed(6)} is above the $${SPEND_LIMIT_USD.toFixed(2)} guard.`);
  }
}

async function scanOutputs(): Promise<void> {
  const files: string[] = [];
  for (const dir of [cassetteDir, resultsDir]) {
    const names = await readdir(dir);
    for (const name of names) {
      if (name.endsWith(".json") || name.endsWith(".txt")) {
        files.push(path.join(dir, name));
      }
    }
  }
  const configured = [process.env["ANTHROPIC_API_KEY"] ?? "", process.env["OPENAI_API_KEY"] ?? ""].filter(
    (value) => value.length >= 12,
  );
  const findings = await findSecrets(files, configured);
  if (findings.length > 0) {
    throw new Error(`Refusing to keep files that still contain secrets: ${findings.map((item) => item.file).join(", ")}`);
  }
}

async function writeSummary(body: Report): Promise<void> {
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary === undefined || summary.length === 0) {
    return;
  }
  const totals = body.totals;
  const lines = [
    "## Realistic suite",
    "",
    "| | Live run 1 | Strict replay |",
    "| --- | --- | --- |",
    `| Wall | ${totals.liveWallMsRun1} ms | ${totals.replayWallMs} ms |`,
    `| Cost | $${totals.recordedCostUsdRun1.toFixed(6)} | $0 |`,
    "",
    `Live runs: ${totals.liveWallMsRuns.join(" ms, ")} ms.`,
    `Trajectory differences: ${totals.trajectoryDifferences} of ${totals.comparisons}.`,
    `Answer differences: ${totals.answerDifferences} of ${totals.comparisons}.`,
    `Replay differences: ${totals.replayDifferences} of ${totals.replayPasses}.`,
    `Total live spend (3 runs + prompt change): $${totals.totalLiveSpendUsd.toFixed(6)}.`,
    "",
  ];
  await appendFile(summary, `${lines.join("\n")}\n`);
}

function logCase(label: string, recorded: RecordedCase, spent: number): void {
  process.stdout.write(
    `${label} ${recorded.id} ${recorded.liveWallMs}ms tools=${recorded.toolCalls} llm=${recorded.llmCalls} $${recorded.estimatedUsd.toFixed(6)} spent=$${spent.toFixed(6)} parallel=${recorded.parallel}\n`,
  );
}

function sumUsd(values: readonly number[]): number {
  const micro = values.reduce((total, value) => total + Math.round(value * 1_000_000), 0);
  return micro / 1_000_000;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function runCommand(
  command: string,
  args: readonly string[],
  extra: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const secrets = [process.env["ANTHROPIC_API_KEY"] ?? "", process.env["OPENAI_API_KEY"] ?? ""].filter((value) => value.length >= 8);
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: repoRoot,
      env: { ...process.env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: scrubSecrets(Buffer.concat(stdout).toString("utf8"), secrets),
        stderr: scrubSecrets(Buffer.concat(stderr).toString("utf8"), secrets),
      });
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const secrets = [process.env["ANTHROPIC_API_KEY"] ?? "", process.env["OPENAI_API_KEY"] ?? ""].filter((value) => value.length >= 8);
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${scrubSecrets(message, secrets)}\n`);
    process.exitCode = 1;
  });
}
