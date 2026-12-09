import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { readCassette } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { startFakeMcpServer } from "../fixtures/mcp-server.mjs";
import type { FaultRecovery } from "./faults.js";
import { startMcpProxy, stopMcpProxy, type McpProxyHandle } from "./index.js";

const fixture = fileURLToPath(new URL("../fixtures/mcp-server.mjs", import.meta.url));

describe("MCP fault injection", () => {
  it("returns an isError tool result, then lets a different call continue", async () => {
    const cassettePath = await recordEcho();
    const recovery = latch();
    const replay = await openReplay(cassettePath, recovery, [
      { tool: "echo", action: "error", error: "EACCES" },
    ]);
    try {
      const denied = await roundTrip(replay.client, 1, "tools/call", { name: "echo", arguments: { text: "hello" } });
      expect(denied["result"]).toEqual({
        content: [{ type: "text", text: "EACCES" }],
        isError: true,
      });
      expect(recovery.active()).toBe(true);
      const extra = await roundTrip(replay.client, 2, "tools/call", { name: "echo", arguments: { text: "other" } });
      expect(extra["result"]).toMatchObject({ isError: true, content: [{ text: "EACCES" }] });
      expect(replay.proxy.getFailure()).toBeUndefined();
      expect(replay.proxy.getFaults().map((event) => event.detail)).toEqual(["EACCES", "EACCES"]);
    } finally {
      await stopMcpProxy(replay.proxy);
    }
    const text = await readFile(cassettePath, "utf8");
    expect(text).not.toContain("EACCES");
  });

  it("faults only the numbered call and only the named server", async () => {
    const cassettePath = await recordEcho();
    const first = await openReplay(cassettePath, latch(), [
      { tool: "echo", action: "error", error: "-32602", occurrence: 2 },
      { tool: "echo", action: "error", error: "nope", server: "memory" },
    ], "filesystem");
    try {
      const kept = await roundTrip(first.client, 4, "tools/call", { name: "echo", arguments: { text: "hello" } });
      expect(kept["result"]).toEqual({ echo: { text: "hello" } });
      const coded = await roundTrip(first.client, 5, "tools/call", { name: "echo", arguments: { text: "hello" } });
      expect(coded["error"]).toMatchObject({ code: -32602, message: "Invalid params" });
      expect(first.proxy.getFaults()).toHaveLength(1);
    } finally {
      await stopMcpProxy(first.proxy);
    }
  });

  it("adds latency and still returns the recorded result", async () => {
    const cassettePath = await recordEcho();
    const replay = await openReplay(cassettePath, latch(), [{ tool: "echo", action: "latency", ms: 40 }]);
    try {
      const started = Date.now();
      const body = await roundTrip(replay.client, 9, "tools/call", { name: "echo", arguments: { text: "hello" } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(30);
      expect(body["result"]).toEqual({ echo: { text: "hello" } });
      expect(replay.proxy.getFailure()).toBeUndefined();
    } finally {
      await stopMcpProxy(replay.proxy);
    }
  });

  it("returns HTTP 429 and drops a timed-out call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cassette-mcp-fault-http-"));
    const cassettePath = join(dir, "http.cassette.json");
    const upstream = await startFakeMcpServer();
    const recorded = await startMcpProxy({
      cassettePath,
      mode: "record",
      transport: "streamable-http",
      upstream: upstream.url,
      listen: { host: "127.0.0.1", port: 0 },
      recordedAt: "2026-01-01T00:00:00.000Z",
    });
    await post(recorded.url ?? "", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } });
    await stopMcpProxy(recorded);
    await upstream.close();

    const limited = await startMcpProxy({
      cassettePath,
      mode: "replay-strict",
      transport: "streamable-http",
      listen: { host: "127.0.0.1", port: 0 },
      faults: [{ tool: "echo", action: "ratelimit" }],
      serverName: "filesystem",
      sessionId: "mcp-1",
    });
    try {
      const response = await post(limited.url ?? "", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "hello" } },
      });
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("1");
      const body = (await response.json()) as { error: { message: string; data: { httpStatus: number } } };
      expect(body.error.message).toBe("Too Many Requests");
      expect(body.error.data.httpStatus).toBe(429);
    } finally {
      await stopMcpProxy(limited);
    }

    const cassette = await readCassette(cassettePath);
    expect(cassette.interactions.length).toBeGreaterThan(0);
    const dropped = await startMcpProxy({
      cassettePath,
      mode: "replay-strict",
      transport: "streamable-http",
      listen: { host: "127.0.0.1", port: 0 },
      faults: [{ tool: "echo", action: "timeout", ms: 20 }],
      sessionId: "mcp-1",
    });
    try {
      await expect(
        post(dropped.url ?? "", {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "hello" } },
        }),
      ).rejects.toThrow();
    } finally {
      await stopMcpProxy(dropped);
    }
  });
});

async function recordEcho(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cassette-mcp-fault-"));
  const cassettePath = join(dir, "echo.cassette.json");
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startMcpProxy({
    cassettePath,
    mode: "record",
    transport: "stdio",
    command: process.execPath,
    args: [fixture],
    input,
    output,
    recordedAt: "2026-01-01T00:00:00.000Z",
    sessionId: "filesystem",
  });
  const client = stdioClient(input, output);
  client.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } });
  await client.readJson();
  client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hello" } } });
  await client.readJson();
  await stopMcpProxy(proxy);
  return cassettePath;
}

async function openReplay(
  cassettePath: string,
  recovery: FaultRecovery,
  faults: NonNullable<Parameters<typeof startMcpProxy>[0]["faults"]>,
  serverName = "filesystem",
): Promise<{ proxy: McpProxyHandle; client: StdioClient }> {
  const input = new PassThrough();
  const output = new PassThrough();
  const proxy = await startMcpProxy({
    cassettePath,
    mode: "replay-strict",
    transport: "stdio",
    command: process.execPath,
    args: ["-e", "process.stderr.write('spawned')"],
    input,
    output,
    sessionId: serverName,
    serverName,
    faults,
    recovery,
  });
  return { proxy, client: stdioClient(input, output) };
}

function latch(): FaultRecovery {
  let open = false;
  return {
    active: () => open,
    activate: () => {
      open = true;
    },
  };
}

async function roundTrip(client: StdioClient, id: number, method: string, params: unknown): Promise<Record<string, unknown>> {
  client.send({ jsonrpc: "2.0", id, method, params });
  return client.readJson();
}

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

interface StdioClient {
  send(message: unknown): void;
  readJson(): Promise<Record<string, unknown>>;
}

function stdioClient(input: PassThrough, output: PassThrough): StdioClient {
  const lines: string[] = [];
  let pending: ((line: string) => void) | undefined;
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        if (pending !== undefined) {
          const resolve = pending;
          pending = undefined;
          resolve(line);
        } else {
          lines.push(line);
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  return {
    send(message) {
      input.write(`${JSON.stringify(message)}\n`);
    },
    readJson() {
      const queued = lines.shift();
      if (queued !== undefined) {
        return Promise.resolve(JSON.parse(queued) as Record<string, unknown>);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for a stdio frame")), 4000);
        pending = (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        };
      });
    },
  };
}
