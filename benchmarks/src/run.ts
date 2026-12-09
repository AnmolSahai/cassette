import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

import { startFakeAnthropic } from "./fake-anthropic.js";
import { startFakeOpenAI } from "./fake-openai.js";
import { metricsFromFile } from "./metrics.js";
import { findSecrets, scrubSecrets } from "./secrets.js";
import { DEFAULT_MODEL, repoRoot, scenarios, type Scenario } from "./scenarios.js";

const require = createRequire(path.join(repoRoot, "package.json"));
const tsxCli = require.resolve("tsx/cli");
const cassetteBin = path.join(repoRoot, "packages/cli/dist/bin.js");

export interface ScenarioReport {
  id: string;
  title: string;
  client: string;
  server: string;
  transport: Scenario["transport"];
  model: string;
  liveWallMs: number;
  strictReplayWallMs: number;
  hybridReplayWallMs: number;
  recordedUpstreamMs: number;
  toolCalls: number;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedUsd: number;
  priceKnown: boolean;
  strictReplayUsd: number;
  usdSavedByStrictReplay: number;
  hybridInputTokens: number;
  hybridOutputTokens: number;
  hybridEstimatedUsd: number;
  usdSavedByHybrid: number;
  strictExact: boolean;
  hybridExact: boolean;
  hybridToolsMatch: boolean | null;
  answer: string;
  cassette: string;
  error?: string;
}

export interface SuiteOptions {
  mode: "fake" | "live";
  cassetteDir: string;
  resultsFile: string;
  model: string;
  only?: string;
}

export async function runSuite(options: SuiteOptions): Promise<ScenarioReport[]> {
  assertNode();
  await mkdir(options.cassetteDir, { recursive: true });
  await mkdir(path.dirname(options.resultsFile), { recursive: true });
  const memoryDir = path.join(tmpdir(), "cassette-bench-memory");
  await mkdir(memoryDir, { recursive: true });
  let selected = scenarios(memoryDir).filter((scenario) => options.only === undefined || scenario.id === options.only);
  if (selected.length === 0) {
    throw new Error(`No scenario named ${options.only ?? ""}`);
  }
  if (options.mode === "live") {
    selected = selected.filter((scenario) => keepLiveScenario(scenario, options.only !== undefined));
    if (selected.length === 0) {
      throw new Error("No live scenario has an API key set.");
    }
  }
  const reports: ScenarioReport[] = [];
  let spent = 0;
  for (const scenario of selected) {
    const report = await runScenario(scenario, options);
    reports.push(report);
    spent += report.estimatedUsd + report.hybridEstimatedUsd;
    if (options.mode === "live" && spent > 2) {
      throw new Error(`Stopping: estimated spend $${spent.toFixed(4)} exceeded the $2 guard.`);
    }
  }
  const secrets = secretsInEnv();
  const files = (await readdir(options.cassetteDir)).filter((name) => name.endsWith(".cassette.json")).map((name) => path.join(options.cassetteDir, name));
  const findings = await findSecrets(files, secrets);
  if (findings.length > 0) {
    const summary = findings.map((finding) => `${finding.file} (${finding.rule})`).join("\n");
    throw new Error(`Refusing to keep cassettes that still contain secrets:\n${summary}`);
  }
  const models = [...new Set(reports.map((report) => report.model))];
  const body = {
    mode: options.mode,
    model: models.length === 1 ? (models[0] ?? options.model) : options.model,
    generatedAt: new Date().toISOString(),
    totalEstimatedUsd: roundUsd(reports.reduce((sum, report) => sum + report.estimatedUsd + report.hybridEstimatedUsd, 0)),
    scenarios: reports,
  };
  await writeFile(options.resultsFile, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  return reports;
}

async function runScenario(scenario: Scenario, options: SuiteOptions): Promise<ScenarioReport> {
  const cassette = path.join(options.cassetteDir, `${scenario.id}.cassette.json`);
  const base: ScenarioReport = {
    id: scenario.id,
    title: scenario.title,
    client: scenario.client,
    server: scenario.server,
    transport: scenario.transport,
    model: scenario.model ?? options.model,
    liveWallMs: 0,
    strictReplayWallMs: 0,
    hybridReplayWallMs: 0,
    recordedUpstreamMs: 0,
    toolCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedUsd: 0,
    priceKnown: true,
    strictReplayUsd: 0,
    usdSavedByStrictReplay: 0,
    hybridInputTokens: 0,
    hybridOutputTokens: 0,
    hybridEstimatedUsd: 0,
    usdSavedByHybrid: 0,
    strictExact: false,
    hybridExact: false,
    hybridToolsMatch: null,
    answer: "",
    cassette,
  };
  let http: RunningServer | undefined;
  let fake: ScriptedModel | undefined;
  try {
    if (scenario.http !== undefined) {
      http = await startHttpServer(scenario);
    }
    if (options.mode === "fake") {
      fake = await startScriptedModel(scenario.provider);
    }
    const recorded = await cassetteRun(scenario, options, cassette, "record", http?.url, fake?.url);
    base.liveWallMs = recorded.wallMs;
    if (recorded.exitCode !== 0 || recorded.bench === undefined) {
      base.error = failureText(recorded, options);
      return base;
    }
    base.answer = recorded.bench.answer;
    const metrics = await metricsFromFile(cassette, scenario.model ?? options.model);
    base.recordedUpstreamMs = metrics.recordedUpstreamMs;
    base.toolCalls = metrics.toolCalls;
    base.llmCalls = metrics.llmCalls;
    base.inputTokens = metrics.inputTokens;
    base.outputTokens = metrics.outputTokens;
    base.cacheReadTokens = metrics.cacheReadTokens;
    base.cacheWriteTokens = metrics.cacheWriteTokens;
    base.estimatedUsd = metrics.estimatedUsd;
    base.priceKnown = metrics.priceKnown;
    base.usdSavedByStrictReplay = metrics.estimatedUsd;
    await http?.stop();
    http = undefined;
    await fake?.close();
    fake = undefined;

    const strict = await cassetteRun(scenario, options, cassette, "replay", undefined, undefined);
    base.strictReplayWallMs = strict.wallMs;
    base.strictExact = strict.exitCode === 0 && strict.bench?.answer === recorded.bench.answer;
    if (!base.strictExact && base.error === undefined) {
      base.error = failureText(strict, options);
    }

    if (options.mode === "fake") {
      fake = await startScriptedModel(scenario.provider);
    }
    const hybrid = await cassetteRun(scenario, options, cassette, "hybrid", undefined, fake?.url);
    base.hybridReplayWallMs = hybrid.wallMs;
    base.hybridInputTokens = hybrid.bench?.inputTokens ?? 0;
    base.hybridOutputTokens = hybrid.bench?.outputTokens ?? 0;
    base.hybridEstimatedUsd = roundUsd(
      (base.hybridInputTokens * metrics.price.inputPerMillion + base.hybridOutputTokens * metrics.price.outputPerMillion) / 1_000_000,
    );
    base.usdSavedByHybrid = roundUsd(base.estimatedUsd - base.hybridEstimatedUsd);
    const verdict = hybridVerdict(hybrid.stderr, hybrid.exitCode);
    base.hybridToolsMatch = verdict.toolsMatch;
    base.hybridExact = hybrid.exitCode === 0 && hybrid.bench?.answer === recorded.bench.answer;
    if (!base.hybridExact && base.strictExact && base.error === undefined) {
      base.error = failureText(hybrid, options);
    }
    return base;
  } catch (error) {
    base.error = scrubSecrets(error instanceof Error ? error.message : String(error), secretsInEnv());
    return base;
  } finally {
    await http?.stop();
    await fake?.close();
  }
}

interface BenchLine {
  answer: string;
  inputTokens: number;
  outputTokens: number;
}

interface Capture {
  exitCode: number;
  wallMs: number;
  stdout: string;
  stderr: string;
  bench?: BenchLine;
}

async function cassetteRun(
  scenario: Scenario,
  options: SuiteOptions,
  cassette: string,
  phase: "record" | "replay" | "hybrid",
  mcpUpstream: string | undefined,
  llmUpstream: string | undefined,
): Promise<Capture> {
  const args = [phase === "record" ? "record" : "replay"];
  if (phase === "hybrid") {
    args.push("--hybrid");
  }
  args.push("--cassette", cassette, "--cwd", repoRoot, "--description", scenario.title, "--mcp-transport", scenario.transport);
  if (scenario.stdio !== undefined && phase === "record") {
    args.push("--mcp-command", process.execPath);
    for (const arg of scenario.stdio.args) {
      args.push("--mcp-arg", arg);
    }
  }
  if (phase === "record" && mcpUpstream !== undefined) {
    args.push("--mcp-upstream", mcpUpstream);
  }
  if (llmUpstream !== undefined) {
    args.push(upstreamFlag(scenario.provider), llmUpstream);
  }
  args.push("--", process.execPath, tsxCli, scenario.agent);
  const env = childEnv(scenario, options);
  const started = Date.now();
  const child = spawn(process.execPath, [cassetteBin, ...args], { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  const stdoutPromise = text(child.stdout);
  const stderrPromise = text(child.stderr);
  const [stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, exitOf(child)]);
  const bench = parseBench(stdout);
  return {
    exitCode,
    wallMs: Date.now() - started,
    stdout,
    stderr,
    ...(bench !== undefined ? { bench } : {}),
  };
}

function childEnv(scenario: Scenario, options: SuiteOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CASSETTE_BIN: cassetteBin,
    CASSETTE_BENCH_SCENARIO: scenario.id,
    ANTHROPIC_MODEL: options.model,
    OPENAI_MODEL: scenario.model ?? process.env["OPENAI_MODEL"] ?? "gpt-4o-mini",
  };
  if (options.mode === "fake") {
    env["CASSETTE_BENCH_FAKE"] = "1";
    env["ANTHROPIC_API_KEY"] = "sk-ant-cassette-bench-fake-key";
    env["OPENAI_API_KEY"] = "sk-cassette-bench-fake-key";
  }
  const extra = scenario.stdio?.env ?? scenario.http?.env;
  if (extra !== undefined) {
    Object.assign(env, extra);
  }
  return env;
}

function parseBench(stdout: string): BenchLine | undefined {
  const line = stdout.split("\n").find((item) => item.startsWith("BENCH "));
  if (line === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(line.slice("BENCH ".length)) as Partial<BenchLine>;
  if (typeof parsed.answer !== "string") {
    return undefined;
  }
  return {
    answer: parsed.answer,
    inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : 0,
    outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : 0,
  };
}

function hybridVerdict(stderr: string, exitCode: number): { toolsMatch: boolean | null } {
  if (stderr.includes("CASSETTE DIVERGED")) {
    return { toolsMatch: false };
  }
  if (stderr.includes("same tool trajectory")) {
    return { toolsMatch: true };
  }
  if (stderr.includes("different tool trajectory")) {
    return { toolsMatch: false };
  }
  return { toolsMatch: exitCode === 0 ? true : null };
}

function failureText(capture: Capture, options: SuiteOptions): string {
  const text = scrubSecrets(`${capture.stderr}\n${capture.stdout}`.slice(-4000), secretsInEnv(options));
  return `exit ${capture.exitCode}: ${text}`;
}

function secretsInEnv(_options?: SuiteOptions): string[] {
  return [process.env["ANTHROPIC_API_KEY"] ?? "", process.env["OPENAI_API_KEY"] ?? ""];
}

interface ScriptedModel {
  url: string;
  close(): Promise<void>;
}

function startScriptedModel(provider: Scenario["provider"]): Promise<ScriptedModel> {
  switch (provider) {
    case "openai":
      return startFakeOpenAI();
    case "anthropic":
      return startFakeAnthropic();
    default:
      return assertNever(provider);
  }
}

function upstreamFlag(provider: Scenario["provider"]): string {
  switch (provider) {
    case "openai":
      return "--openai-upstream";
    case "anthropic":
      return "--anthropic-upstream";
    default:
      return assertNever(provider);
  }
}

function keepLiveScenario(scenario: Scenario, required: boolean): boolean {
  if (hasProviderKey(scenario.provider)) {
    return true;
  }
  const name = providerKeyName(scenario.provider);
  if (required) {
    throw new Error(`${name} is not set. Live benchmarks run in GitHub Actions, where the key is a repository secret.`);
  }
  process.stderr.write(`skipping ${scenario.id}: ${name} is not set\n`);
  return false;
}

function hasProviderKey(provider: Scenario["provider"]): boolean {
  const value = process.env[providerKeyName(provider)];
  return value !== undefined && value.length > 0;
}

function providerKeyName(provider: Scenario["provider"]): string {
  switch (provider) {
    case "openai":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    default:
      return assertNever(provider);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected provider ${String(value)}`);
}

interface RunningServer {
  url: string;
  stop(): Promise<void>;
}

async function startHttpServer(scenario: Scenario): Promise<RunningServer> {
  if (scenario.http === undefined) {
    throw new Error(`${scenario.id} has no HTTP server`);
  }
  const port = await freePort();
  const child = spawn(process.execPath, scenario.http.args, {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(port), ...scenario.http.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = `http://127.0.0.1:${port}/mcp`;
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${scenario.id} HTTP server exited ${child.exitCode}: ${stderr}`);
    }
    try {
      const response = await fetch(url, { method: "GET", headers: { accept: "text/event-stream" } });
      await response.body?.cancel();
      if (response.status === 405 || response.status === 200 || response.status === 406) {
        return {
          url,
          stop: async () => {
            child.kill();
            await exitOf(child);
          },
        };
      }
    } catch {
      await delay(100);
    }
  }
  child.kill();
  throw new Error(`${scenario.id} HTTP server did not listen on ${url}: ${stderr}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("could not bind a port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function text(stream: NodeJS.ReadableStream | null): Promise<string> {
  if (stream === null) {
    return Promise.resolve("");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

function exitOf(child: ChildProcess): Promise<number> {
  if (child.exitCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function assertNode(): void {
  const major = Number(process.versions.node.split(".")[0] ?? "0");
  if (major < 22) {
    throw new Error(`These MCP reference servers need Node 22 or newer. This process is Node ${process.versions.node}.`);
  }
}

async function main(): Promise<void> {
  const live = process.argv.includes("--live");
  const fake = process.argv.includes("--fake") || !live;
  const onlyFlag = process.argv.indexOf("--only");
  const only = onlyFlag === -1 ? undefined : process.argv[onlyFlag + 1];
  if (only !== undefined && (only.length === 0 || only.startsWith("--"))) {
    throw new Error("--only needs a scenario id");
  }
  const resultsFlag = process.argv.indexOf("--results");
  const resultsArg = resultsFlag === -1 ? undefined : process.argv[resultsFlag + 1];
  if (resultsFlag !== -1 && (resultsArg === undefined || resultsArg.length === 0 || resultsArg.startsWith("--"))) {
    throw new Error("--results needs a file path");
  }
  const mode = live ? "live" : "fake";
  const cassetteDir = path.join(repoRoot, "benchmarks", mode === "live" ? "cassettes" : "fake-cassettes");
  const resultsFile = resultsArg === undefined ? path.join(repoRoot, "benchmarks", "results", `${mode}.json`) : path.resolve(resultsArg);
  const reports = await runSuite({
    mode: fake && !live ? "fake" : "live",
    cassetteDir,
    resultsFile,
    model: process.env["ANTHROPIC_MODEL"] ?? DEFAULT_MODEL,
    ...(only !== undefined ? { only } : {}),
  });
  for (const report of reports) {
    const mark = report.strictExact ? "strict ok" : "strict FAIL";
    const hybrid = report.hybridExact ? "hybrid ok" : "hybrid FAIL";
    process.stdout.write(
      `${report.id}\t${mark}\t${hybrid}\t${report.liveWallMs}ms -> ${report.strictReplayWallMs}ms\ttools ${report.toolCalls}\t$${report.estimatedUsd}\n`,
    );
    if (report.error !== undefined) {
      process.stderr.write(`${report.id}\n${report.error}\n`);
    }
  }
  if (reports.some((report) => !report.strictExact)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
