import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { CassetteIntegrityError, CassetteMismatchError, readCassette, recordInteraction, writeCassette } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { startMcpProxy, stopMcpProxy, type McpProxyHandle } from "./index.js";

const fixture = fileURLToPath(new URL("../fixtures/mcp-server.mjs", import.meta.url));

describe("stdio proxy", () => {
  it("records a session and replays it byte-for-byte without spawning the server", async () => {
    const { dir, cassettePath, marker } = await tempPaths();
    const recorded = await recordScript(cassettePath);
    const cassette = await readCassette(cassettePath);
    expect(cassette.interactions.every((frame, index) => frame.seq === index)).toBe(true);
    const progress = cassette.interactions.find(
      (frame) => frame.kind === "mcp" && frame.direction === "server-to-client" && frame.message.method === "notifications/progress",
    );
    const tool = cassette.interactions.find(
      (frame) =>
        frame.kind === "mcp" &&
        frame.direction === "client-to-server" &&
        frame.message.method === "tools/call" &&
        isRecord(frame.message.params) &&
        frame.message.params["name"] === "progress",
    );
    expect(progress).toBeDefined();
    expect(tool).toBeDefined();
    if (progress === undefined || tool === undefined || progress.kind !== "mcp" || tool.kind !== "mcp") {
      throw new Error("expected progress frames");
    }
    expect(progress.seq).toBeLessThan(tool.seq);
    expect(tool.session).toEqual({ id: "mcp-1", protocolVersion: "2025-06-18" });
    expect(tool.http).toBeUndefined();

    const replayed = await replayScript(cassettePath, marker);
    expect(replayed.lines).toEqual(recorded.lines);
    expect(replayed.spawned).toBe(false);
    const again = await replayScript(cassettePath, join(dir, "marker-again"));
    expect(again.lines).toEqual(replayed.lines);
    const before = await readFile(cassettePath, "utf8");
    await replayScript(cassettePath, join(dir, "marker-third"));
    expect(await readFile(cassettePath, "utf8")).toBe(before);
  });

  it("echoes the live JSON-RPC id and fails loudly when arguments diverge", async () => {
    const { cassettePath, marker } = await tempPaths();
    await recordCalls(cassettePath, async (client) => {
      await roundTrip(client, 1, "initialize", initializeParams());
      client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await roundTrip(client, 2, "tools/list", {});
      await roundTrip(client, 3, "tools/list", { cursor: "p2" });
    });

    const replay = await openStdio("replay-strict", cassettePath, marker);
    try {
      await roundTrip(replay.client, 70, "initialize", initializeParams());
      replay.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const page = await roundTrip(replay.client, 99, "tools/list", {});
      expect(page["id"]).toBe(99);
      expect(page["result"]).toMatchObject({ nextCursor: "p2" });
      const wrong = await roundTrip(replay.client, 5, "tools/list", { cursor: "nope" });
      expect(wrong["error"]).toMatchObject({ message: expect.stringContaining("Strict replay diverged") });
      expect(replay.proxy.getFailure()).toBeInstanceOf(CassetteMismatchError);
    } finally {
      await stopMcpProxy(replay.proxy);
    }

    const retry = await openStdio("replay-strict", cassettePath, `${marker}-retry`);
    try {
      await roundTrip(retry.client, 1, "initialize", initializeParams());
      retry.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      await roundTrip(retry.client, 2, "tools/list", {});
      const page2 = await roundTrip(retry.client, 3, "tools/list", { cursor: "p2" });
      expect(page2["result"]).toEqual({ tools: [{ name: "fail" }] });
      expect(retry.proxy.getFailure()).toBeUndefined();
    } finally {
      await stopMcpProxy(retry.proxy);
    }
  });

  it("commits overlapping calls when they finish and strict replay matches either order", async () => {
    const { cassettePath } = await tempPaths();
    const record = await openStdio("record", cassettePath);
    try {
      await roundTrip(record.client, 1, "initialize", initializeParams());
      record.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      record.client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo", arguments: { delayMs: 250, label: "slow" } },
      });
      record.client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { delayMs: 0, label: "fast" } },
      });
      const first = await record.client.readJson();
      const second = await record.client.readJson();
      expect(first["id"]).toBe(3);
      expect(second["id"]).toBe(2);
    } finally {
      await stopMcpProxy(record.proxy);
    }

    const cassette = await readCassette(cassettePath);
    const echoes = cassette.interactions.filter(
      (frame) => frame.kind === "mcp" && frame.message.method === "tools/call",
    );
    const fast = echoes[0];
    const slow = echoes[1];
    if (fast === undefined || slow === undefined || fast.kind !== "mcp" || slow.kind !== "mcp") {
      throw new Error("expected two echo frames");
    }
    expect(isRecord(fast.message.params) && fast.message.params["arguments"]).toMatchObject({ label: "fast" });
    expect(fast.seq).toBeLessThan(slow.seq);
    expect(slow.timing.offsetMs).toBeLessThanOrEqual(fast.timing.offsetMs);
    expect(slow.timing.durationMs).toBeGreaterThanOrEqual(200);
    if (slow.timing.offsetMs < fast.timing.offsetMs) {
      expect(slow.match.sequence).toBeLessThan(fast.match.sequence ?? 0);
    }

    const good = await openStdio("replay-strict", cassettePath);
    try {
      await roundTrip(good.client, 1, "initialize", initializeParams());
      good.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      good.client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo", arguments: { delayMs: 250, label: "slow" } },
      });
      good.client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { delayMs: 0, label: "fast" } },
      });
      const slowReply = await good.client.readJson();
      const fastReply = await good.client.readJson();
      expect(slowReply["id"]).toBe(2);
      expect(slowReply["result"]).toEqual({ echo: { delayMs: 250, label: "slow" } });
      expect(fastReply["id"]).toBe(3);
      expect(fastReply["result"]).toEqual({ echo: { delayMs: 0, label: "fast" } });
      expect(good.proxy.getFailure()).toBeUndefined();
    } finally {
      await stopMcpProxy(good.proxy);
    }

    const bad = await openStdio("replay-strict", cassettePath);
    try {
      await roundTrip(bad.client, 1, "initialize", initializeParams());
      bad.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      bad.client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo", arguments: { delayMs: 0, label: "missing" } },
      });
      const diverged = await bad.client.readJson();
      expect(diverged["error"]).toMatchObject({
        message: expect.stringContaining("Strict replay diverged"),
      });
      expect(String((diverged["error"] as { message?: string }).message)).toContain("Closest candidate");
      expect(String((diverged["error"] as { message?: string }).message)).toContain("missing");
      expect(bad.proxy.getFailure()).toBeInstanceOf(CassetteMismatchError);
    } finally {
      await stopMcpProxy(bad.proxy);
    }
  });

  it("records a dead server as a transport error and replays that error with no process", async () => {
    const { cassettePath, marker } = await tempPaths();
    const record = await openStdio("record", cassettePath);
    try {
      await roundTrip(record.client, 1, "initialize", initializeParams());
      record.client.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "die", arguments: {} } });
      const failure = await record.client.readJson();
      expect(failure["error"]).toMatchObject({ data: { type: "transport" } });
    } finally {
      await stopMcpProxy(record.proxy);
    }
    const cassette = await readCassette(cassettePath);
    const died = cassette.interactions.at(-1);
    expect(died?.kind).toBe("mcp");
    if (died?.kind === "mcp") {
      expect(died.error?.type).toBe("transport");
      expect(died.response).toBeUndefined();
    }

    const replay = await openStdio("replay-strict", cassettePath, marker);
    try {
      await roundTrip(replay.client, 8, "initialize", initializeParams());
      replay.client.send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "die", arguments: {} } });
      const failure = await replay.client.readJson();
      expect(failure["id"]).toBe(9);
      expect(failure["error"]).toMatchObject({ data: { type: "transport" } });
      expect(replay.spawned()).toBe(false);
    } finally {
      await stopMcpProxy(replay.proxy);
    }
  });

  it("treats a different protocol version as a different request", async () => {
    const { cassettePath } = await tempPaths();
    await recordCalls(cassettePath, async (client) => {
      await roundTrip(client, 1, "initialize", initializeParams());
    });
    const replay = await openStdio("replay-strict", cassettePath);
    try {
      const diverged = await roundTrip(replay.client, 1, "initialize", initializeParams("1999-01-01"));
      expect(diverged["error"]).toMatchObject({ message: expect.stringContaining("Strict replay diverged") });
      expect(replay.proxy.getFailure()).toBeInstanceOf(CassetteMismatchError);
    } finally {
      await stopMcpProxy(replay.proxy);
    }
  });

  it("serves replay-hybrid from the cassette and ignores a neighboring LLM frame", async () => {
    const { cassettePath, marker } = await tempPaths();
    const recorded = await recordScript(cassettePath);
    const cassette = await readCassette(cassettePath);
    await writeCassette(
      cassettePath,
      recordInteraction(cassette, {
        kind: "llm",
        provider: "openai",
        request: {
          method: "POST",
          url: "https://api.openai.com/v1/chat/completions",
          headers: { "content-type": "application/json" },
          body: { model: "gpt-4o-mini" },
        },
        response: { status: 200, headers: {}, body: { id: "chatcmpl-example" } },
        timing: { offsetMs: 1, durationMs: 1 },
      }),
    );
    const replay = await replayScript(cassettePath, marker, "replay-hybrid");
    expect(replay.lines).toEqual(recorded.lines);
    expect(replay.spawned).toBe(false);
    const reread = await readCassette(cassettePath);
    expect(reread.interactions.at(-1)?.kind).toBe("llm");
  });

  it("does not treat a stdio recording as a streamable HTTP session", async () => {
    const { cassettePath } = await tempPaths();
    await recordCalls(cassettePath, async (client) => {
      await roundTrip(client, 1, "initialize", initializeParams());
    });
    const proxy = await startMcpProxy({
      cassettePath,
      mode: "replay-strict",
      transport: "streamable-http",
      listen: { host: "127.0.0.1", port: 0 },
    });
    try {
      const response = await fetch(proxy.url ?? "", {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initializeParams() }),
      });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("no remaining recorded streamable-http");
    } finally {
      await stopMcpProxy(proxy);
    }
  });

  it("refuses a cassette that fails integrity", async () => {
    const { cassettePath } = await tempPaths();
    await recordCalls(cassettePath, async (client) => {
      await roundTrip(client, 1, "initialize", initializeParams());
    });
    const text = await readFile(cassettePath, "utf8");
    await writeFile(cassettePath, text.replace(/sha256:[a-f0-9]{64}/, `sha256:${"ab".repeat(32)}`));
    await expect(openStdio("replay-strict", cassettePath)).rejects.toThrow(CassetteIntegrityError);
  });
});

async function recordScript(cassettePath: string): Promise<{ lines: string[] }> {
  const session = await openStdio("record", cassettePath);
  try {
    const lines = await runScript(session.client);
    return { lines };
  } finally {
    await stopMcpProxy(session.proxy);
  }
}

async function replayScript(
  cassettePath: string,
  marker: string,
  mode: "replay-strict" | "replay-hybrid" = "replay-strict",
): Promise<{ lines: string[]; spawned: boolean }> {
  const session = await openStdio(mode, cassettePath, marker);
  try {
    const lines = await runScript(session.client);
    return { lines, spawned: session.spawned() };
  } finally {
    await stopMcpProxy(session.proxy);
  }
}

async function recordCalls(cassettePath: string, run: (client: StdioClient) => Promise<void>): Promise<void> {
  const session = await openStdio("record", cassettePath);
  try {
    await run(session.client);
  } finally {
    await stopMcpProxy(session.proxy);
  }
}

async function runScript(client: StdioClient): Promise<string[]> {
  const received: string[] = [];
  const next = async (): Promise<Record<string, unknown>> => {
    const line = await client.readLine();
    received.push(line);
    return JSON.parse(line) as Record<string, unknown>;
  };
  const request = async (id: number, method: string, params: unknown): Promise<Record<string, unknown>> => {
    client.send({ jsonrpc: "2.0", id, method, params });
    return next();
  };

  await request(1, "initialize", initializeParams());
  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const page1 = await request(2, "tools/list", {});
  expect(page1["result"]).toMatchObject({ nextCursor: "p2" });
  const page2 = await request(3, "tools/list", { cursor: "p2" });
  expect(page2["result"]).toEqual({ tools: [{ name: "fail" }] });
  await request(4, "tools/call", { name: "set_mode", arguments: { mode: "a" } });
  const listedA = await request(5, "tools/call", { name: "list", arguments: {} });
  expect(listedA["result"]).toEqual({ items: ["a"] });
  await request(6, "tools/call", { name: "set_mode", arguments: { mode: "b" } });
  const listedB = await request(7, "tools/call", { name: "list", arguments: {} });
  expect(listedB["result"]).toEqual({ items: ["b"] });

  client.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "progress", arguments: {} } });
  const note = await next();
  expect(note["method"]).toBe("notifications/progress");
  const done = await next();
  expect(done["result"]).toEqual({ done: true });

  const failed = await request(9, "tools/call", { name: "fail", arguments: {} });
  expect(failed["error"]).toMatchObject({ code: -32000, message: "tool failed" });
  const echoed = await request(10, "tools/call", { name: "echo", arguments: { text: "hello" } });
  expect(echoed["result"]).toEqual({ echo: { text: "hello" } });

  client.send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "ask", arguments: {} } });
  const roots = await next();
  expect(roots["method"]).toBe("roots/list");
  client.send({ jsonrpc: "2.0", id: roots["id"], result: { roots: [] } });
  const asked = await next();
  expect(asked["result"]).toEqual({ accepted: true, roots: { roots: [] } });
  return received;
}

async function roundTrip(client: StdioClient, id: number, method: string, params: unknown): Promise<Record<string, unknown>> {
  client.send({ jsonrpc: "2.0", id, method, params });
  return client.readJson();
}

function initializeParams(protocolVersion = "2025-06-18"): Record<string, unknown> {
  return {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "cassette-test", version: "0" },
  };
}

interface Opened {
  proxy: McpProxyHandle;
  client: StdioClient;
  spawned: () => boolean;
}

async function openStdio(
  mode: "record" | "replay-strict" | "replay-hybrid",
  cassettePath: string,
  marker?: string,
): Promise<Opened> {
  const input = new PassThrough();
  const output = new PassThrough();
  const markerPath = marker ?? `${cassettePath}.spawned`;
  const args =
    mode === "record"
      ? [fixture]
      : ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "spawned")`];
  const proxy = await startMcpProxy({
    cassettePath,
    mode,
    transport: "stdio",
    command: process.execPath,
    args,
    input,
    output,
    recordedAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    proxy,
    client: stdioClient(input, output),
    spawned: () => existsSync(markerPath),
  };
}

interface StdioClient {
  send(message: unknown): void;
  readLine(): Promise<string>;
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
  const readLine = (): Promise<string> => {
    const queued = lines.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a stdio frame")), 4000);
      pending = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
    });
  };
  return {
    send(message) {
      input.write(`${JSON.stringify(message)}\n`);
    },
    readLine,
    async readJson() {
      return JSON.parse(await readLine()) as Record<string, unknown>;
    },
  };
}

async function tempPaths(): Promise<{ dir: string; cassettePath: string; marker: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cassette-mcp-stdio-"));
  return {
    dir,
    cassettePath: join(dir, "session.cassette.json"),
    marker: join(dir, "spawned"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
