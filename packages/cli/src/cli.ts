import { spawn } from "node:child_process";
import { connect } from "node:net";
import path from "node:path";
import { readCassette, type CassetteMode, type McpTransport } from "agent-cassette-core";

import { childEnv, describeMode, modeFromEnv, parseCassetteMode } from "./env.js";
import { readMcpConfig } from "./mcp-config.js";
import { resolveCassettePath } from "./paths.js";
import { openSession, type SessionOptions } from "./session.js";
import { formatCassetteDiff, formatInspect, type HybridReplayOptions } from "./trajectory.js";
import { errorMessage, isPlainObject } from "./util.js";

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
  --match <exact|tools>     Hybrid and diff comparison. exact is the default.
                            tools compares the tool-name sequence and ignores args.
  --ignore-args <list>      Hybrid and diff. Comma-separated tool or tool.path.
                            Repeatable. tool ignores every argument of that tool.
  --unordered-reads         Hybrid and diff. Consecutive read-only calls compare
                            as a set. Read-only comes from tools/list annotations
                            and from --read-only.
  --read-only <tools>       Comma-separated tool names treated as read-only.
  --color                   Color the trajectory diff.
  --no-color                Plain text. Also implied by NO_COLOR.
  --llm-port <port>         LLM proxy port. Default: ephemeral. CASSETTE_LLM_PORT.
  --mcp-port <port>         MCP proxy port. Default: ephemeral. CASSETTE_MCP_PORT.
  --mcp-transport <kind>    stdio or streamable-http. Default: streamable-http.
  --mcp-command <bin>       Upstream MCP command when recording stdio.
  --mcp-arg <arg>           Argument for --mcp-command. Repeatable.
  --mcp-config <path>       mcp.json with mcpServers. One proxy per server, one
                            cassette session each. Writes a rewritten config and
                            sets CASSETTE_MCP_CONFIG. Replay does not start servers.
  --mcp-config-out <path>   Rewritten config path. Default: <cwd>/.cassette/mcp.json.
  --fault <spec>            Replay only. Repeatable. tool:<name>=error:<code|message>,
                            timeout:<ms>, ratelimit, latency:<ms>. Optional @<n> and
                            server:<name>: prefix. llm=error:529|overloaded, llm=ratelimit.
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
--mcp-config also sets CASSETTE_MCP_CONFIG to the rewritten mcp.json.
Point an MCP stdio client at: cassette mcp-bridge
With --mcp-config, each stdio server in the rewritten file runs the
cassette bridge: node bridge.mjs --server <name>
cassette mcp-bridge --server <name> is the same bridge.

A divergent replay prints CASSETTE DIVERGED and exits 1.
A fault run reports FAULTS and does not fail only because the agent recovers.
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
      return runMcpBridge(rest, options);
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
  const hybridError = hybridFlagError(command, parsed.flags);
  if (hybridError !== undefined) {
    return fail(options, hybridError);
  }
  if (command === "record" && parsed.flags.faults.length > 0) {
    return fail(options, "cassette record does not take --fault. Faults are injected on replay.");
  }
  if (parsed.flags.mcpConfigOut !== undefined && parsed.flags.mcpConfig === undefined) {
    return fail(options, "--mcp-config-out requires --mcp-config.");
  }
  if (parsed.flags.mcpConfig !== undefined && (parsed.flags.mcpCommand !== undefined || parsed.flags.mcpArgs.length > 0 || parsed.flags.mcpUpstream !== undefined)) {
    return fail(options, "Pass either --mcp-config or the single-server --mcp-command and --mcp-upstream flags.");
  }
  const cwd = path.resolve(parsed.flags.cwd ?? process.cwd());
  const cassettePath = resolveCassettePath(cwd, parsed.flags.cassette, process.env["CASSETTE_PATH"], split.child);
  const mode = modeFor(command, parsed.flags);
  const session = await openSession(await sessionOptions(parsed.flags, cassettePath, mode, cwd));
  const sink = createSink(options);
  const banner = [
    `${command === "record" ? "Recording" : command === "replay" ? "Replaying" : "Proxy"} ${cassettePath} (${describeMode(mode)})`,
    session.preloadPath !== undefined ? `LLM preload (${session.llmBaseUrl})` : `LLM ${session.llmBaseUrl}`,
    session.mcpConfigPath !== undefined
      ? `MCP config ${session.mcpConfigPath}`
      : session.mcpUrl !== undefined
        ? `MCP ${session.mcpUrl}`
        : `MCP stdio port ${session.mcpStdioPort ?? ""}`,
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
  const split = partitionDiffArgs(argv);
  if ("error" in split) {
    return fail(options, split.error);
  }
  if (split.files.length !== 2) {
    return fail(options, "Usage: cassette diff <left.cassette.json> <right.cassette.json>");
  }
  const parsed = parseFlags(split.flags);
  if ("error" in parsed) {
    return fail(options, parsed.error);
  }
  if (parsed.flags.color && parsed.flags.noColor) {
    return fail(options, "Pass either --color or --no-color, not both.");
  }
  const [leftPath, rightPath] = split.files;
  if (leftPath === undefined || rightPath === undefined) {
    return fail(options, "Usage: cassette diff <left.cassette.json> <right.cassette.json>");
  }
  const [left, right] = await Promise.all([readCassette(leftPath), readCassette(rightPath)]);
  const diff = formatCassetteDiff(leftPath, rightPath, left, right, compareOptions(parsed.flags, process.stdout));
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

async function runMcpBridge(argv: readonly string[], options: CliOptions): Promise<CliResult> {
  const server = bridgeServer(argv);
  if (typeof server !== "string" && server !== undefined) {
    return fail(options, server.error);
  }
  const raw = bridgePort(server);
  if (raw === undefined) {
    return fail(
      options,
      "CASSETTE_MCP_STDIO_PORT is not set. Start cassette record or cassette replay first.",
    );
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

function bridgeServer(argv: readonly string[]): string | undefined | { error: string } {
  let server: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg !== "--server") {
      return { error: `Unknown option "${arg}". cassette mcp-bridge accepts --server <name>.` };
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("-")) {
      return { error: "--server needs the MCP server name." };
    }
    server = value;
    index += 1;
  }
  return server;
}

function bridgePort(server: string | undefined): string | undefined {
  if (server !== undefined) {
    const mapped = portFromMap(process.env["CASSETTE_MCP_STDIO_PORTS"], server);
    if (mapped !== undefined) {
      return mapped;
    }
  }
  const single = process.env["CASSETTE_MCP_STDIO_PORT"];
  if (single !== undefined && /^\d+$/.test(single)) {
    return single;
  }
  return undefined;
}

function portFromMap(raw: string | undefined, server: string): string | undefined {
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return undefined;
    }
    const port = parsed[server];
    if (typeof port === "number" && Number.isInteger(port) && port >= 0) {
      return String(port);
    }
    if (typeof port === "string" && /^\d+$/.test(port)) {
      return port;
    }
  } catch {
    return undefined;
  }
  return undefined;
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
  mcpConfig?: string;
  mcpConfigOut?: string;
  faults: string[];
  strict: boolean;
  hybrid: boolean;
  help: boolean;
  llmPreload: boolean;
  match?: "exact" | "tools";
  ignoreArgs: string[];
  unorderedReads: boolean;
  readOnly: string[];
  color: boolean;
  noColor: boolean;
}

async function sessionOptions(flags: Flags, cassettePath: string, mode: CassetteMode, cwd: string): Promise<SessionOptions> {
  const servers = flags.mcpConfig === undefined ? undefined : await readMcpConfig(path.resolve(cwd, flags.mcpConfig));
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
    ...(flags.hybrid ? { hybrid: compareOptions(flags, process.stderr) } : {}),
    ...(servers !== undefined
      ? {
          mcpServers: servers,
          mcpConfigDirectory: path.dirname(path.resolve(cwd, flags.mcpConfig ?? cwd)),
          mcpConfigOut: path.resolve(cwd, flags.mcpConfigOut ?? path.join(".cassette", "mcp.json")),
        }
      : {}),
    ...(flags.faults.length > 0 ? { faultSpecs: flags.faults } : {}),
  };
}

function compareOptions(flags: Flags, stream: NodeJS.WriteStream): HybridReplayOptions {
  return {
    ...(flags.match !== undefined ? { match: flags.match } : {}),
    ...(flags.ignoreArgs.length > 0 ? { ignoreArgs: flags.ignoreArgs } : {}),
    ...(flags.unorderedReads ? { unorderedReads: true } : {}),
    ...(flags.readOnly.length > 0 ? { readOnly: flags.readOnly } : {}),
    color: useColor(stream, flags),
  };
}

function hybridFlagError(command: "record" | "replay" | "proxy", flags: Flags): string | undefined {
  if (flags.color && flags.noColor) {
    return "Pass either --color or --no-color, not both.";
  }
  const used =
    flags.match !== undefined || flags.ignoreArgs.length > 0 || flags.unorderedReads || flags.readOnly.length > 0;
  if (!used) {
    return undefined;
  }
  if (command === "replay" && flags.hybrid) {
    return undefined;
  }
  return "--match, --ignore-args, --unordered-reads, and --read-only apply to replay --hybrid.";
}

function useColor(stream: NodeJS.WriteStream, flags: Flags): boolean {
  if (flags.noColor) {
    return false;
  }
  if (flags.color) {
    return true;
  }
  if (process.env["NO_COLOR"] !== undefined) {
    return false;
  }
  const force = process.env["FORCE_COLOR"];
  if (force !== undefined && force !== "" && force !== "0") {
    return true;
  }
  return stream.isTTY === true;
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
  const flags: Flags = {
    mcpArgs: [],
    faults: [],
    strict: false,
    hybrid: false,
    help: false,
    llmPreload: false,
    ignoreArgs: [],
    unorderedReads: false,
    readOnly: [],
    color: false,
    noColor: false,
  };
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
      case "--unordered-reads":
        flags.unorderedReads = true;
        break;
      case "--color":
        flags.color = true;
        break;
      case "--no-color":
        flags.noColor = true;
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
      case "--description":
      case "--match":
      case "--ignore-args":
      case "--read-only":
      case "--mcp-config":
      case "--mcp-config-out":
      case "--fault": {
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
    case "--match": {
      const mode = parseMatchMode(value);
      if (typeof mode !== "string") {
        return mode;
      }
      flags.match = mode;
      return undefined;
    }
    case "--ignore-args": {
      const items = parseCommaList(value, arg);
      if (!Array.isArray(items)) {
        return items;
      }
      for (const item of items) {
        const dot = item.indexOf(".");
        if (dot === 0 || (dot !== -1 && item.slice(dot + 1).length === 0)) {
          return { error: `${arg} entry "${item}" must be tool or tool.path.` };
        }
      }
      flags.ignoreArgs.push(...items);
      return undefined;
    }
    case "--read-only": {
      const items = parseCommaList(value, arg);
      if (!Array.isArray(items)) {
        return items;
      }
      flags.readOnly.push(...items);
      return undefined;
    }
    case "--mcp-config":
      flags.mcpConfig = value;
      return undefined;
    case "--mcp-config-out":
      flags.mcpConfigOut = value;
      return undefined;
    case "--fault":
      flags.faults.push(value);
      return undefined;
    default:
      return { error: `Unknown option "${arg}".` };
  }
}

function parseMatchMode(value: string): "exact" | "tools" | { error: string } {
  if (value === "exact" || value === "tools") {
    return value;
  }
  return { error: `--match must be exact or tools. Received "${value}".` };
}

function parseCommaList(value: string, flag: string): string[] | { error: string } {
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    return { error: `${flag} needs a tool name.` };
  }
  return items;
}

function partitionDiffArgs(argv: readonly string[]): { flags: string[]; files: string[] } | { error: string } {
  const flags: string[] = [];
  const files: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--unordered-reads" || arg === "--no-color" || arg === "--color") {
      flags.push(arg);
      continue;
    }
    if (arg === "--match" || arg === "--ignore-args" || arg === "--read-only") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { error: `${arg} needs a value.` };
      }
      flags.push(arg, value);
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { error: `Unknown option "${arg}".` };
    }
    files.push(arg);
  }
  return { flags, files };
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
