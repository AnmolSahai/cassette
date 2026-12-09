import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CassetteMode, RedactionRule } from "agent-cassette-core";
import {
  modeFromEnv,
  openSession,
  pushProcessEnv,
  readMcpConfig,
  type CassetteSession,
  type HybridReplayOptions,
} from "agent-cassette";
import { test as baseTest } from "vitest";

export interface CassetteContext {
  mode: CassetteMode;
  cassettePath: string;
  llmBaseUrl: string;
  mcpUrl?: string;
  env: Readonly<Record<string, string>>;
}

export interface WithCassetteOptions {
  /** Directory for `<name>.cassette.json`. Default: a `cassettes` folder next to the caller. */
  dir?: string;
  /** Wins over `CASSETTE_MODE` and over the missing-file default. */
  mode?: CassetteMode;
  /** Record even when the cassette file already exists. */
  record?: boolean;
  openaiUpstream?: string;
  anthropicUpstream?: string;
  mcpUpstream?: string;
  mcpTransport?: "stdio" | "streamable-http";
  mcpCommand?: string;
  mcpArgs?: readonly string[];
  /** mcp.json. One proxy per named server. Replay does not start those servers. */
  mcpConfig?: string;
  /** Rewritten config path. Default: <cwd>/.cassette/mcp.json. Requires mcpConfig. */
  mcpConfigOut?: string;
  /**
   * Replay faults. Repeatable specs such as `tool:write_file=error:EACCES` and
   * `llm=error:529|overloaded`. A fault run is usually paired with hybrid mode
   * or an assertion on the agent's behavior. Strict replay does not fail only
   * because the agent then takes a recovery path.
   */
  faults?: readonly string[];
  rules?: readonly RedactionRule[];
  description?: string;
  /**
   * Hybrid comparison. `exact` is the default. `tools` compares tool names only.
   * Ignored unless the run is hybrid.
   */
  match?: "exact" | "tools";
  /** `tool` or `tool.path`, applied by hybrid replay and ignored on strict replay. */
  ignoreArgs?: readonly string[];
  /** Treat consecutive read-only tool calls as an unordered set during hybrid replay. */
  unorderedReads?: boolean;
  /** Tool names treated as read-only, in addition to `tools/list` `readOnlyHint`. */
  readOnly?: readonly string[];
}

/**
 * Run `fn` against a cassette. Records when the file is missing or
 * `CASSETTE_MODE=record`. Replays strict otherwise. Proxy URLs are injected
 * into `process.env` for the duration of `fn` (`OPENAI_BASE_URL`,
 * `CASSETTE_MCP_URL`, and the rest of the cassette child environment).
 */
export async function withCassette<T>(
  name: string,
  fn: (context: CassetteContext) => Promise<T>,
  options: WithCassetteOptions = {},
): Promise<T> {
  const dir = options.dir ?? path.join(callerDirectory(), "cassettes");
  const cassettePath = path.join(dir, cassetteFileName(name));
  const mode = resolveMode(existsSync(cassettePath), options);
  const mcpConfigPath = options.mcpConfig === undefined ? undefined : path.resolve(options.mcpConfig);
  const mcpServers = mcpConfigPath === undefined ? undefined : await readMcpConfig(mcpConfigPath);
  const session = await openSession({
    mode,
    cassettePath,
    ...(options.openaiUpstream !== undefined ? { openaiUpstream: options.openaiUpstream } : {}),
    ...(options.anthropicUpstream !== undefined ? { anthropicUpstream: options.anthropicUpstream } : {}),
    ...(options.mcpUpstream !== undefined ? { mcpUpstream: options.mcpUpstream } : {}),
    ...(options.mcpTransport !== undefined ? { mcpTransport: options.mcpTransport } : {}),
    ...(options.mcpCommand !== undefined ? { mcpCommand: options.mcpCommand } : {}),
    ...(options.mcpArgs !== undefined ? { mcpArgs: options.mcpArgs } : {}),
    ...(mcpServers !== undefined && mcpConfigPath !== undefined
      ? {
          mcpServers,
          mcpConfigDirectory: path.dirname(mcpConfigPath),
          mcpConfigOut: options.mcpConfigOut ?? path.join(path.dirname(cassettePath), ".cassette", "mcp.json"),
        }
      : {}),
    ...(options.faults !== undefined ? { faultSpecs: options.faults } : {}),
    ...(options.rules !== undefined ? { rules: options.rules } : {}),
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...hybridOptions(options),
  });
  const restore = pushProcessEnv(session.env);
  try {
    return await runWithSession(session, fn, mode);
  } finally {
    restore();
  }
}

/**
 * Vitest fixture. `createCassetteTest("read-notes")` then
 * `test("replays", async ({ cassette }) => { ... })`.
 */
export function createCassetteTest(name: string, options: WithCassetteOptions = {}) {
  const callerDir = path.join(callerDirectory(), "cassettes");
  return baseTest.extend<{ cassette: CassetteContext }>({
    cassette: async ({ task: _task }, use) => {
      await withCassette(
        name,
        async (context) => {
          await use(context);
        },
        { ...options, dir: options.dir ?? callerDir },
      );
    },
  });
}

async function runWithSession<T>(
  session: CassetteSession,
  fn: (context: CassetteContext) => Promise<T>,
  mode: CassetteMode,
): Promise<T> {
  const context: CassetteContext = {
    mode: session.mode,
    cassettePath: session.cassettePath,
    llmBaseUrl: session.llmBaseUrl,
    env: session.env,
    ...(session.mcpUrl !== undefined ? { mcpUrl: session.mcpUrl } : {}),
  };
  try {
    const result = await fn(context);
    const report = await session.close(0, { write: mode === "record", allowEmpty: true });
    if (report.exitCode !== 0) {
      throw new Error(report.stderr.trim());
    }
    return result;
  } catch (error) {
    const report = await session.close(1, { write: mode === "record", allowEmpty: true });
    if (report.divergence !== undefined || report.hybridSame === false) {
      throw new Error(report.stderr.trim(), { cause: error });
    }
    throw error;
  }
}

function hybridOptions(options: WithCassetteOptions): { hybrid: HybridReplayOptions } | Record<string, never> {
  if (
    options.match === undefined &&
    options.ignoreArgs === undefined &&
    options.unorderedReads !== true &&
    (options.readOnly === undefined || options.readOnly.length === 0)
  ) {
    return {};
  }
  return {
    hybrid: {
      ...(options.match !== undefined ? { match: options.match } : {}),
      ...(options.ignoreArgs !== undefined ? { ignoreArgs: options.ignoreArgs } : {}),
      ...(options.unorderedReads === true ? { unorderedReads: true } : {}),
      ...(options.readOnly !== undefined && options.readOnly.length > 0 ? { readOnly: options.readOnly } : {}),
    },
  };
}

function resolveMode(exists: boolean, options: WithCassetteOptions): CassetteMode {
  if (options.mode !== undefined) {
    return options.mode;
  }
  if (process.env["CASSETTE_MODE"] !== undefined && process.env["CASSETTE_MODE"] !== "") {
    return modeFromEnv("replay-strict");
  }
  if (options.record === true || !exists) {
    return "record";
  }
  return "replay-strict";
}

function cassetteFileName(name: string): string {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Cassette name "${name}" must use letters, numbers, dots, underscores, or hyphens.`);
  }
  return `${trimmed}.cassette.json`;
}

function callerDirectory(): string {
  const stack = new Error().stack ?? "";
  for (const line of stack.split("\n")) {
    const file = frameFile(line);
    if (file === undefined || isAdapterFrame(file)) {
      continue;
    }
    return path.dirname(file);
  }
  throw new Error("Could not locate the caller of withCassette. Pass options.dir to choose the cassette directory.");
}

function frameFile(line: string): string | undefined {
  const paren = /\(([^)]+)\)/.exec(line);
  const bare = /\bat\s+(?:async\s+)?(\S+)/.exec(line);
  const raw = paren?.[1] ?? bare?.[1];
  if (raw === undefined) {
    return undefined;
  }
  const cleaned = raw.replace(/:\d+:\d+$/, "");
  if (cleaned.startsWith("file://")) {
    try {
      return fileURLToPath(cleaned);
    } catch {
      return undefined;
    }
  }
  if (cleaned.startsWith("/") || /^[A-Za-z]:\\/.test(cleaned)) {
    return cleaned;
  }
  return undefined;
}

function isAdapterFrame(file: string): boolean {
  const normalized = file.split(path.sep).join("/");
  if (normalized.includes("/node_modules/") || normalized.includes("/node:")) {
    return true;
  }
  return normalized.includes("/packages/vitest/src/") && !normalized.endsWith(".test.ts");
}
