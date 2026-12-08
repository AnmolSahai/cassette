import { spawn, type ChildProcess } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Socket } from "node:net";
import type { JsonRpcMessage, JsonRpcResponse } from "cassette-core";
import type { McpProxyOptions } from "cassette-mcp-proxy";

import {
  decodeBody,
  forwardHttp,
  headerRecord,
  listenHttp,
  readBody,
  storedHeaders,
  upstreamUrl,
  writeHttp,
} from "./http.js";
import type { CassetteStore, McpUpstream } from "./store.js";
import { assertNever, errorMessage, isPlainObject } from "./util.js";

export async function startFakeMcpProxy(
  options: McpProxyOptions,
  store: CassetteStore,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  if (options.transport === "stdio" && store.mode === "record" && options.command === undefined) {
    throw new Error("stdio record needs --mcp-command.");
  }
  const upstream =
    options.transport === "stdio" && options.command !== undefined && store.mode === "record"
      ? await LineProcess.start(options.command, options.args ?? [])
      : undefined;
  switch (options.transport) {
    case "stdio":
      return startStdio(options, store, upstream);
    case "streamable-http":
      return startHttp(options, store);
    default:
      return assertNever(options.transport);
  }
}

async function startHttp(
  options: McpProxyOptions,
  store: CassetteStore,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const listener = await listenHttp(options.listen?.host ?? "127.0.0.1", options.listen?.port ?? 0, (req, res) => {
    void handleHttp(req, res, store);
  });
  return listener;
}

async function handleHttp(req: IncomingMessage, res: ServerResponse, store: CassetteStore): Promise<void> {
  if (req.method !== "POST") {
    writeHttp(res, {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { error: { message: "Cassette MCP proxy expects POST /mcp" } },
    });
    return;
  }
  try {
    const raw = await readBody(req);
    const headers = headerRecord(req.headers);
    const parsed = decodeBody(raw, headers["content-type"] ?? "application/json");
    const message = parseRpcMessage(parsed);
    if (message === undefined) {
      writeHttp(res, {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { error: { message: "Expected one JSON-RPC 2.0 message" } },
      });
      return;
    }
    const origin = store.mcpUpstream;
    const outcome = await store.handleMcp({
      message,
      envelope: {
        method: req.method,
        url: upstreamUrl(origin ?? "http://127.0.0.1", req.url),
        headers: storedHeaders(headers),
      },
      forward:
        origin === undefined
          ? undefined
          : async () => {
              const http = await forwardHttp(origin, req.method ?? "POST", req.url, headers, raw);
              return upstreamFromHttp(http.status, http.headers, http.body);
            },
    });
    writeHttp(res, outcome);
  } catch (error) {
    writeHttp(res, {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { error: { message: errorMessage(error) } },
    });
  }
}

async function startStdio(
  options: McpProxyOptions,
  store: CassetteStore,
  upstream: LineProcess | undefined,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const host = options.listen?.host ?? "127.0.0.1";
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    attachStdioClient(socket, store, upstream);
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(options.listen?.port ?? 0, host, () => {
      server.removeListener("error", onError);
      server.on("error", () => undefined);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("MCP stdio proxy did not bind a TCP port");
  }
  return {
    port: address.port,
    url: `stdio://${host}:${address.port}`,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await upstream?.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function attachStdioClient(socket: Socket, store: CassetteStore, upstream: LineProcess | undefined): void {
  let buffer = "";
  let chain = Promise.resolve();
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines: string[] = [];
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      lines.push(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    for (const line of lines) {
      chain = chain.then(async () => {
        const reply = await handleStdioLine(line, store, upstream);
        if (reply !== undefined) {
          socket.write(reply);
        }
      });
    }
  });
}

async function handleStdioLine(
  line: string,
  store: CassetteStore,
  upstream: LineProcess | undefined,
): Promise<string | undefined> {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`;
  }
  const message = parseRpcMessage(parsed);
  if (message === undefined) {
    return `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } })}\n`;
  }
  const outcome = await store.handleMcp({
    message,
    forward: upstream === undefined ? undefined : () => upstream.request(message),
  });
  if (outcome.body === undefined) {
    return undefined;
  }
  return `${typeof outcome.body === "string" ? outcome.body : JSON.stringify(outcome.body)}\n`;
}

function upstreamFromHttp(status: number, headers: Record<string, string>, body: unknown): McpUpstream {
  const response = parseRpcResponse(body);
  if (response === undefined) {
    return { status, headers, error: "MCP upstream did not return a JSON-RPC response" };
  }
  return { status, headers, response };
}

class LineProcess {
  private readonly pending = new Map<string, (value: McpUpstream) => void>();
  private buffer = "";

  private constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
  }

  static async start(command: string, args: readonly string[]): Promise<LineProcess> {
    const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolve());
    });
    return new LineProcess(child);
  }

  request(message: JsonRpcMessage): Promise<McpUpstream> {
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    if (!("id" in message)) {
      return Promise.resolve({ status: 202, headers: {} });
    }
    const key = String(message.id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`MCP stdio upstream timed out waiting for id ${key}`));
      }, 15_000);
      this.pending.set(key, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  async close(): Promise<void> {
    this.child.kill();
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();
        return;
      }
      this.child.once("exit", () => resolve());
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (line.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      const response = parseRpcResponse(parsed);
      if (response === undefined || response.id === null) {
        continue;
      }
      const pending = this.pending.get(String(response.id));
      if (pending !== undefined) {
        this.pending.delete(String(response.id));
        pending({ status: 200, headers: {}, response });
      }
    }
  }
}

export function parseRpcMessage(value: unknown): JsonRpcMessage | undefined {
  if (!isPlainObject(value) || value["jsonrpc"] !== "2.0" || typeof value["method"] !== "string" || value["method"].length === 0) {
    return undefined;
  }
  const method = value["method"];
  const params = value["params"];
  if (!Object.hasOwn(value, "id") || value["id"] === undefined) {
    return params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
  }
  const id = value["id"];
  if (typeof id !== "string" && typeof id !== "number") {
    return undefined;
  }
  return params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
}

export function parseRpcResponse(value: unknown): JsonRpcResponse | undefined {
  if (!isPlainObject(value) || value["jsonrpc"] !== "2.0") {
    return undefined;
  }
  const id = value["id"];
  if (typeof id !== "string" && typeof id !== "number" && id !== null) {
    return undefined;
  }
  if ("result" in value && !("error" in value)) {
    return { jsonrpc: "2.0", id, result: value["result"] };
  }
  const failure = value["error"];
  if (!isPlainObject(failure) || typeof failure["code"] !== "number" || typeof failure["message"] !== "string") {
    return undefined;
  }
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: failure["code"],
      message: failure["message"],
      ...(failure["data"] !== undefined ? { data: failure["data"] } : {}),
    },
  };
}
