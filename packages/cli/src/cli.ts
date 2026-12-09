import { spawn } from "node:child_process";
import { connect } from "node:net";
import path from "node:path";
import { readCassette, type CassetteMode, type McpTransport } from "agent-cassette-core";

import { childEnv, describeMode, modeFromEnv, parseCassetteMode } from "./env.js";
import { resolveCassettePath } from "./paths.js";
import { openSession, type SessionOptions } from "./session.js";
import { formatCassetteDiff, formatInspect } from "./trajectory.js";
import { errorMessage } from "./util.js";

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CliOptions {
  signal?: AbortSignal;
  /** Write banners and child output as they happen. The result strings are still filled in. */
  stream?: boolean;
  onReady?: () => void;
}

const HELP = `cassette — record and replay AI agent runs

The npm package is agent-cassette. cassette and agent-cassette are the same command.

Usage:
  cassette record [options] -- <command> [args...]
  cassette replay [options] -- <command> [args...]
  cassette diff <left.cassette.json> <right.cassette.json>
  cassette inspect <file.cassette.json>
  cassette proxy [options]
  cassette mcp-bridge

Options:
  --cassette, -c <path>     Cassette file. Default: <cwd>/<script>.cassette.json,
                            or <cwd>/<dirname>.cassette.json. Overrides CASSETTE_PATH.
  --cwd <dir>               Working directory for the cassette path and the child.
  --strict                  Replay every LLM and MCP call from the cassette (default).
  --hybrid                  Serve MCP from the cassette, call the LLM live, then
                            compare tool trajectory and final state.
  --llm-port <port>         LLM proxy port. Default: ephemeral. CASSETTE_LLM_PORT.
  --mcp-port <port>         MCP proxy port. Default: ephemeral. CASSETTE_MCP_PORT.
  --mcp-transport <kind>    stdio or streamable-http. Default: streamable-http.
  --mcp-command <bin>       Upstream MCP command when recording stdio.
  --mcp-arg <arg>           Argument for --mcp-command. Repeatable.
  --openai-upstream <url>   Record/hybrid target. Default: OPENAI_BASE_URL, then
                            https://api.openai.com. Replay reads this from the file.
  --anthropic-upstream <url>
  --mcp-upstream <url>      Upstream MCP HTTP endpoint used while recording.
  --description <text>      Stored in the cassette meta when recording.
  --llm-preload             Record LLM calls with the fetch preload instead of
                            OPENAI_BASE_URL. The child must be Node.

The child receives CASSETTE_MODE, CASSETTE_PATH, CASSETTE_LLM_BASE_URL,
OPENAI_BASE_URL, ANTHROPIC_BASE_URL, CASSETTE_MCP_TRANSPORT, and either
CASSETTE_MCP_URL (streamable HTTP) or CASSETTE_MCP_STDIO_PORT (stdio).
Point an MCP stdio client at: cassette mcp-bridge

A divergent replay prints CASSETTE DIVERGED and exits 1.
Hybrid replay exits 1 when the tool trajectory or the final state differs.
`;

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  try {
    return await dispatch(argv, options);
  } catch (error) {
    return fail(options, `CASSETTE FAILED\n${errorMessage(error)}`);
  }
}

async function dispatch(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    return ok(options, HELP);
  }
  switch (command) {
    case "record":
    case "replay":
    case "proxy":
      return runProxyCommand(command, rest, options);
    case "diff":
      return runDiff(rest, options);
    case "inspect":
      return runInspect(rest, options);
    case "mcp-bridge":
      return runMcpBridge(options);
    default:
      return fail(options, `Unknown command "${command}". Run cassette --help.`);
  }
}

async function runProxyCommand(
  command: "record" | "replay" | "proxy",
  argv: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  const split = splitCommand(argv);
  const parsed = parseFlags(split.flags);
  if ("error" in parsed) {
    return fail(options, parsed.error);
  }
  if (parsed.flags.help) {
    return ok(options, HELP);
  }
  if (command !== "proxy" && split.child.length === 0) {
    return fail(options, `Pass the command after --.\nExample: cassette ${command} -- node agent.js`);
  }
  if (command === "proxy" && split.child.length > 0) {
    return fail(options, "cassette proxy does not take a command. It prints proxy URLs and waits.");
  }
  if (command === "record" && (parsed.flags.strict || parsed.flags.hybrid)) {
    return fail(options, "cassette record does not take --strict or --hybrid.");
  }
  if (parsed.flags.strict && parsed.flags.hybrid) {
    return fail(options, "Pass either --strict or --hybrid, not both.");
  }
  const cwd = path.resolve(parsed.flags.cwd ?? process.cwd());
  const cassettePath = resolveCassettePath(cwd, parsed.flags.cassette, process.env["CASSETTE_PATH"], split.child);
  const mode = modeFor(command, parsed.flags);
  const session = await openSession(sessionOptions(parsed.flags, cassettePath, mode));
  const sink = createSink(options);
  const banner = [
    `${command === "record" ? "Recording" : command === "replay" ? "Replaying" : "Proxy"} ${cassettePath} (${describeMode(mode)})`,
    session.preloadPath !== undefined ? `LLM preload (${session.llmBaseUrl})` : `LLM ${session.llmBaseUrl}`,
    session.mcpUrl !== undefined ? `MCP ${session.mcpUrl}` : `MCP stdio port ${session.mcpStdioPort ?? ""}`,
    "",
  ].join("\n");
  sink.write("stderr", `${banner}\n`);
  let status = 0;
  let write = mode === "record";
  let allowEmpty = command === "record";
  try {
    if (command === "proxy") {
      const exports = Object.entries(session.env)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n");
      sink.write("stdout", `${exports}\n`);
      options.onReady?.();
      await waitForAbort(options.signal);
      allowEmpty = false;
    } else {
      const executable = split.child[0];
      if (executable === undefined) {
        write = false;
        allowEmpty = false;
        return fail(options, `Pass the command after --.\nExample: cassette ${command} -- node agent.js`);
      }
      options.onReady?.();
      const launched = applyPreload(executable, split.child.slice(1), session.preloadPath, childEnv(process.env, session.env));
      const child = spawn(launched.command, launched.args, {
        cwd,
        env: launched.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      session.onDivergence(() => {
        child.kill("SIGTERM");
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrChunks.push(chunk);
      });
      const killChild = (): void => {
        child.kill("SIGTERM");
      };
      status = await new Promise<number>((resolve, reject) => {
        if (options.signal?.aborted) {
          killChild();
        } else {
          options.signal?.addEventListener("abort", killChild, { once: true });
        }
        child.once("error", (error) => {
          write = false;
          allowEmpty = false;
          options.signal?.removeEventListener("abort", killChild);
          reject(error);
        });
        child.once("exit", (code) => {
          options.signal?.removeEventListener("abort", killChild);
          resolve(code ?? 1);
        });
      });
      sink.write("stdout", Buffer.concat(stdoutChunks).toString("utf8"));
      sink.write("stderr", Buffer.concat(stderrChunks).toString("utf8"));
    }
  } finally {
    const closed = await session.close(status, { write, allowEmpty });
    sink.write("stderr", closed.stderr);
    status = closed.exitCode;
  }
  return sink.finish(status);
}

async function runDiff(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const files = positionals(argv);
  if ("error" in files) {
    return fail(options, files.error);
  }
  if (files.values.length !== 2) {
    return fail(options, "Usage: cassette diff <left.cassette.json> <right.cassette.json>");
  }
  const [leftPath, rightPath] = files.values;
  if (leftPath === undefined || rightPath === undefined) {
    return fail(options, "Usage: cassette diff <left.cassette.json> <right.cassette.json>");
  }
  const [left, right] = await Promise.all([readCassette(leftPath), readCassette(rightPath)]);
  const diff = formatCassetteDiff(leftPath, rightPath, left, right);
  const sink = createSink(options);
  sink.write("stdout", diff.text);
  return sink.finish(diff.same ? 0 : 1);
}

async function runInspect(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const files = positionals(argv);
  if ("error" in files) {
    return fail(options, files.error);
  }
  if (files.values.length !== 1 || files.values[0] === undefined) {
    return fail(options, "Usage: cassette inspect <file.cassette.json>");
  }
  const file = files.values[0];
  const cassette = await readCassette(file);
  return ok(options, formatInspect(file, cassette));
}

async function runMcpBridge(options: CliOptions): Promise<CliResult> {
  const raw = process.env["CASSETTE_MCP_STDIO_PORT"];
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return fail(options, "CASSETTE_MCP_STDIO_PORT is not set. Start cassette record or cassette replay first.");
  }
  await new Promise<void>((resolve, reject) => {
    const socket = connect(Number(raw), "127.0.0.1");
    socket.on("error", reject);
    socket.on("connect", () => {
      process.stdin.pipe(socket);
      socket.pipe(process.stdout);
    });
    const finish = (): void => resolve();
    socket.on("close", finish);
    options.signal?.addEventListener("abort", () => {
      socket.end();
      finish();
    });
  });
  return ok(options, "");
}

interface Flags {
  cassette?: string;
  cwd?: string;
  llmPort?: number;
  mcpPort?: number;
  mcpTransport?: McpTransport;
  mcpCommand?: string;
  mcpArgs: string[];
  openaiUpstream?: string;
  anthropicUpstream?: string;
  mcpUpstream?: string;
  description?: string;
  strict: boolean;
  hybrid: boolean;
  help: boolean;
  llmPreload: boolean;
}

function sessionOptions(flags: Flags, cassettePath: string, mode: CassetteMode): SessionOptions {
  return {
    mode,
    cassettePath,
    ...(flags.llmPort !== undefined ? { llmPort: flags.llmPort } : {}),
    ...(flags.mcpPort !== undefined ? { mcpPort: flags.mcpPort } : {}),
    ...(flags.mcpTransport !== undefined ? { mcpTransport: flags.mcpTransport } : {}),
    ...(flags.mcpCommand !== undefined ? { mcpCommand: flags.mcpCommand } : {}),
    ...(flags.mcpArgs.length > 0 ? { mcpArgs: flags.mcpArgs } : {}),
    ...(flags.openaiUpstream !== undefined ? { openaiUpstream: flags.openaiUpstream } : { openaiUpstream: envValue("CASSETTE_OPENAI_UPSTREAM") }),
    ...(flags.anthropicUpstream !== undefined
      ? { anthropicUpstream: flags.anthropicUpstream }
      : { anthropicUpstream: envValue("CASSETTE_ANTHROPIC_UPSTREAM") }),
    ...(flags.mcpUpstream !== undefined ? { mcpUpstream: flags.mcpUpstream } : { mcpUpstream: envValue("CASSETTE_MCP_UPSTREAM") }),
    ...(flags.description !== undefined ? { description: flags.description } : {}),
    ...(flags.llmPreload ? { llmPreload: true } : {}),
  };
}

function modeFor(command: "record" | "replay" | "proxy", flags: Flags): CassetteMode {
  if (command === "record") {
    return "record";
  }
  if (flags.hybrid) {
    return "replay-hybrid";
  }
  if (flags.strict) {
    return "replay-strict";
  }
  const fromEnv = process.env["CASSETTE_MODE"];
  if (fromEnv === "replay-hybrid" || fromEnv === "replay-strict" || (command === "proxy" && fromEnv === "record")) {
    return parseCassetteMode(fromEnv);
  }
  if (command === "proxy") {
    return modeFromEnv("record");
  }
  return "replay-strict";
}

function splitCommand(argv: readonly string[]): { flags: string[]; child: string[] } {
  const index = argv.indexOf("--");
  if (index === -1) {
    return { flags: [...argv], child: [] };
  }
  return { flags: argv.slice(0, index), child: argv.slice(index + 1) };
}

function parseFlags(args: readonly string[]): { flags: Flags } | { error: string } {
  const flags: Flags = { mcpArgs: [], strict: false, hybrid: false, help: false, llmPreload: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    const take = (name: string): string | { error: string } => {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { error: `${name} needs a value.` };
      }
      index += 1;
      return value;
    };
    switch (arg) {
      case "--help":
      case "-h":
        flags.help = true;
        break;
      case "--strict":
        flags.strict = true;
        break;
      case "--hybrid":
        flags.hybrid = true;
        break;
      case "--llm-preload":
        flags.llmPreload = true;
        break;
      case "--cassette":
      case "-c":
      case "--cwd":
      case "--llm-port":
      case "--mcp-port":
      case "--mcp-transport":
      case "--mcp-command":
      case "--mcp-arg":
      case "--openai-upstream":
      case "--anthropic-upstream":
      case "--mcp-upstream":
      case "--description": {
        const value = take(arg);
        if (typeof value !== "string") {
          return value;
        }
        const assigned = assignFlag(flags, arg, value);
        if (assigned !== undefined) {
          return assigned;
        }
        break;
      }
      default:
        return { error: `Unknown option "${arg}". Run cassette --help.` };
    }
  }
  if (flags.llmPort === undefined) {
    const port = optionalPort(process.env["CASSETTE_LLM_PORT"], "CASSETTE_LLM_PORT");
    if (typeof port === "object" && port !== null && "error" in port) {
      return port;
    }
    if (typeof port === "number") {
      flags.llmPort = port;
    }
  }
  if (flags.mcpPort === undefined) {
    const port = optionalPort(process.env["CASSETTE_MCP_PORT"], "CASSETTE_MCP_PORT");
    if (typeof port === "object" && port !== null && "error" in port) {
      return port;
    }
    if (typeof port === "number") {
      flags.mcpPort = port;
    }
  }
  if (flags.mcpTransport === undefined && process.env["CASSETTE_MCP_TRANSPORT"] !== undefined) {
    const transport = parseTransport(process.env["CASSETTE_MCP_TRANSPORT"], "CASSETTE_MCP_TRANSPORT");
    if (typeof transport !== "string") {
      return transport;
    }
    flags.mcpTransport = transport;
  }
  if (flags.mcpCommand === undefined && process.env["CASSETTE_MCP_COMMAND"] !== undefined) {
    flags.mcpCommand = process.env["CASSETTE_MCP_COMMAND"];
  }
  return { flags };
}

function assignFlag(flags: Flags, arg: string, value: string): { error: string } | undefined {
  switch (arg) {
    case "--cassette":
    case "-c":
      flags.cassette = value;
      return undefined;
    case "--cwd":
      flags.cwd = value;
      return undefined;
    case "--llm-port":
    case "--mcp-port": {
      const port = parsePort(value, arg);
      if (typeof port !== "number") {
        return port;
      }
      if (arg === "--llm-port") {
        flags.llmPort = port;
      } else {
        flags.mcpPort = port;
      }
      return undefined;
    }
    case "--mcp-transport": {
      const transport = parseTransport(value, arg);
      if (typeof transport !== "string") {
        return transport;
      }
      flags.mcpTransport = transport;
      return undefined;
    }
    case "--mcp-command":
      flags.mcpCommand = value;
      return undefined;
    case "--mcp-arg":
      flags.mcpArgs.push(value);
      return undefined;
    case "--openai-upstream":
      flags.openaiUpstream = value;
      return undefined;
    case "--anthropic-upstream":
      flags.anthropicUpstream = value;
      return undefined;
    case "--mcp-upstream":
      flags.mcpUpstream = value;
      return undefined;
    case "--description":
      flags.description = value;
      return undefined;
    default:
      return { error: `Unknown option "${arg}".` };
  }
}

function positionals(args: readonly string[]): { values: string[] } | { error: string } {
  const values: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-")) {
      return { error: `Unknown option "${arg}".` };
    }
    values.push(arg);
  }
  return { values };
}

function parsePort(value: string, flag: string): number | { error: string } {
  if (!/^\d+$/.test(value)) {
    return { error: `${flag} expects a port from 0 to 65535.` };
  }
  const port = Number(value);
  if (port > 65535) {
    return { error: `${flag} expects a port from 0 to 65535.` };
  }
  return port;
}

function optionalPort(value: string | undefined, flag: string): number | undefined | { error: string } {
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return parsePort(value, flag);
}

function parseTransport(value: string, flag: string): McpTransport | { error: string } {
  if (value === "stdio" || value === "streamable-http") {
    return value;
  }
  return { error: `${flag} must be stdio or streamable-http.` };
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function applyPreload(
  executable: string,
  args: readonly string[],
  preloadPath: string | undefined,
  env: Record<string, string>,
): { command: string; args: string[]; env: Record<string, string> } {
  if (preloadPath === undefined) {
    return { command: executable, args: [...args], env };
  }
  const base = path.basename(executable);
  if (base === "node" || executable === process.execPath) {
    return { command: executable, args: ["--import", preloadPath, ...args], env };
  }
  const previous = env["NODE_OPTIONS"];
  const flag = preloadPath.includes(" ") ? `--import "${preloadPath}"` : `--import ${preloadPath}`;
  return {
    command: executable,
    args: [...args],
    env: { ...env, NODE_OPTIONS: previous === undefined || previous.length === 0 ? flag : `${previous} ${flag}` },
  };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return new Promise(() => undefined);
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

interface Sink {
  write(target: "stdout" | "stderr", text: string): void;
  finish(exitCode: number): CliResult;
}

function createSink(options: CliOptions): Sink {
  let stdout = "";
  let stderr = "";
  return {
    write(target, text) {
      if (text.length === 0) {
        return;
      }
      if (target === "stdout") {
        stdout += text;
        if (options.stream) {
          process.stdout.write(text);
        }
      } else {
        stderr += text;
        if (options.stream) {
          process.stderr.write(text);
        }
      }
    },
    finish(exitCode) {
      return { exitCode, stdout, stderr };
    },
  };
}

function ok(options: CliOptions, stdout: string): CliResult {
  const sink = createSink(options);
  sink.write("stdout", stdout.endsWith("\n") || stdout.length === 0 ? stdout : `${stdout}\n`);
  return sink.finish(0);
}

function fail(options: CliOptions, stderr: string, stdout = ""): CliResult {
  const sink = createSink(options);
  if (stdout.length > 0) {
    sink.write("stdout", stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  }
  sink.write("stderr", stderr.endsWith("\n") ? stderr : `${stderr}\n`);
  return sink.finish(1);
}
