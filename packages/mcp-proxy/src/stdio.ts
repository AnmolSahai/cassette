import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";

import type { McpTransport } from "agent-cassette-core";

import { McpProxyError } from "./errors.js";
import { delay } from "./faults.js";
import { createLineReader } from "./lines.js";
import type { McpProxyHandle, McpProxyOptions } from "./options.js";
import type { CassetteStore, StoreOptions } from "./store.js";
import { divergenceError, parseWireText, syntheticError, type WireMessage } from "./wire.js";

export async function startStdioProxy(options: McpProxyOptions, store: CassetteStore): Promise<McpProxyHandle> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const ownsProcessStdio = options.input === undefined || options.output === undefined;
  let child: ChildProcess | undefined;
  let transportFailed = false;
  let shuttingDown = false;
  let stopPromise: Promise<void> | undefined;
  let replayQueue: Promise<void> = Promise.resolve();

  if (!store.servesFromCassette) {
    if (options.command === undefined) {
      throw new McpProxyError("STDIO record mode requires command");
    }
    child = spawn(options.command, [...(options.args ?? [])], {
      cwd: options.cwd,
      env: childEnv(options.env),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    const childInput = child.stdin;
    const childOutput = child.stdout;
    if (childInput === null || childOutput === null) {
      throw new McpProxyError("Failed to open the MCP server stdio pipes");
    }
    const failTransport = (message: string): void => {
      if (shuttingDown || transportFailed) {
        return;
      }
      transportFailed = true;
      const responses = store.failAllPending({ type: "transport", message });
      for (const body of responses) {
        writeLine(output, JSON.stringify(body));
      }
    };
    child.on("error", (error) => {
      failTransport(`MCP server failed to start: ${error.message}`);
    });
    child.stdin?.on("error", () => {
      // EPIPE when the server has already exited.
    });
    child.on("exit", (code) => {
      failTransport(`MCP server exited with code ${code ?? "null"}`);
    });
    attachLines(childOutput, (line) => {
      writeLine(output, line);
      const wire = parseWireText(line);
      if (wire === undefined) {
        return;
      }
      try {
        store.noteServer({ wire });
      } catch {
        // The failure is stored on the cassette handle. The client already has the frame.
      }
    });
    attachLines(input, (line) => {
      try {
        const wire = parseWireText(line);
        if (wire === undefined) {
          childInput.write(`${line}\n`);
          return;
        }
        store.beginClient({ wire });
        childInput.write(`${line}\n`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeLine(output, JSON.stringify(divergenceError(null, message)));
      }
    });
    input.on("end", () => {
      childInput.end();
    });
  } else {
    attachLines(input, (line) => {
      replayQueue = replayQueue.then(() => replayStdioLine(output, store, line));
    });
  }

  const handle: McpProxyHandle = {
    mode: options.mode,
    transport: "stdio",
    cassettePath: options.cassettePath,
    getCassette: () => store.getCassette(),
    getFailure: () => store.getFailure(),
    getConsumedSeqs: () => store.getConsumedSeqs(),
    getFaults: () => store.getFaults(),
    stop: () => {
      stopPromise ??= (async () => {
        shuttingDown = true;
        await replayQueue;
        if (child !== undefined) {
          await stopChild(child);
        }
        if (!ownsProcessStdio) {
          input.pause();
        }
        await store.flush();
      })();
      return stopPromise;
    },
  };
  return handle;
}

export function storeOptions(options: McpProxyOptions, transport: McpTransport): StoreOptions {
  return {
    cassettePath: options.cassettePath,
    mode: options.mode,
    transport,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
    ...(options.append !== undefined ? { append: options.append } : {}),
    ...(options.rules !== undefined ? { rules: options.rules } : {}),
    ...(options.onFailure !== undefined ? { onFailure: options.onFailure } : {}),
    ...(options.sink !== undefined ? { sink: options.sink } : {}),
    ...(options.observeSink !== undefined ? { observeSink: options.observeSink } : {}),
    ...(options.faults !== undefined ? { faults: options.faults } : {}),
    ...(options.serverName !== undefined ? { serverName: options.serverName } : {}),
    ...(options.recovery !== undefined ? { recovery: options.recovery } : {}),
  };
}

async function replayStdioLine(
  output: Writable,
  store: CassetteStore,
  line: string,
): Promise<void> {
  const wire = parseWireText(line);
  if (wire === undefined) {
    writeLine(output, JSON.stringify(syntheticError(null, "Parse error")));
    return;
  }
  try {
    const outcome = store.replayClient({ wire });
    if (outcome.delayMs !== undefined) {
      await delay(outcome.delayMs);
    }
    if (outcome.drop === true) {
      output.end();
      return;
    }
    for (const message of outcome.prelude) {
      writeLine(output, message.json);
    }
    if (outcome.response !== undefined) {
      writeLine(output, outcome.response.json);
    }
    for (const message of outcome.postlude) {
      writeLine(output, message.json);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeLine(output, JSON.stringify(divergenceError(requestId(wire), message)));
  }
}

function attachLines(stream: Readable, onLine: (line: string) => void): void {
  const reader = createLineReader((line) => {
    onLine(line);
  });
  stream.on("data", (chunk: Buffer | string) => {
    reader.push(chunk);
  });
  stream.on("end", () => {
    reader.end();
  });
}

function writeLine(stream: Writable, line: string): void {
  stream.write(`${line}\n`);
}

function requestId(wire: WireMessage): number | string | null {
  switch (wire.type) {
    case "request":
      return wire.message.id;
    case "notification":
      return null;
    case "response":
      return wire.message.id;
    default: {
      const unexpected: never = wire;
      throw new McpProxyError(`Unexpected wire message ${JSON.stringify(unexpected)}`);
    }
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill("SIGTERM");
  const exited = once(child, "exit").then(() => true);
  const timer = new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), 500);
  });
  const stopped = await Promise.race([exited, timer]);
  if (!stopped && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

function childEnv(extra: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (extra === undefined) {
    return env;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}
