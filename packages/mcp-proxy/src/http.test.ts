import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CassetteMismatchError, readCassette } from "agent-cassette-core";
import { describe, expect, it } from "vitest";

import { startFakeMcpServer } from "../fixtures/mcp-server.mjs";
import { startMcpProxy, stopMcpProxy, type McpProxyHandle } from "./index.js";
import { createSseParser } from "./sse.js";

const SECRET = "sk-test-abcdefghijklmnopqrstuv";

describe("streamable HTTP proxy", () => {
  it("records SSE, session headers, and GET notifications, then replays them with the server stopped", async () => {
    const cassettePath = await tempCassette();
    const upstream = await startFakeMcpServer();
    const record = await startProxy("record", cassettePath, upstream.url);
    let recorded: string[] = [];
    try {
      recorded = await runHttpScript(record.url ?? "");
    } finally {
      await stopMcpProxy(record);
      await upstream.close();
    }

    const cassette = await readCassette(cassettePath);
    const text = await readFile(cassettePath, "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[REDACTED]");
    const initialize = cassette.interactions[0];
    expect(initialize?.kind).toBe("mcp");
    if (initialize?.kind === "mcp") {
      expect(initialize.session.id).toBe("mcp-1");
      expect(initialize.session.protocolVersion).toBe("2025-06-18");
      expect(initialize.transport).toBe("streamable-http");
      expect(initialize.http?.response?.headers["mcp-session-id"]).toBe("sess-live-1");
      expect(initialize.http?.request.headers["authorization"]).toBe("[REDACTED]");
    }
    const progress = cassette.interactions.find(
      (frame) => frame.kind === "mcp" && frame.direction === "server-to-client",
    );
    expect(progress?.kind).toBe("mcp");
    const getNote = cassette.interactions.find(
      (frame) =>
        frame.kind === "mcp" &&
        frame.direction === "server-to-client" &&
        frame.message.method === "notifications/message",
    );
    expect(getNote?.kind).toBe("mcp");
    if (getNote?.kind === "mcp") {
      expect(getNote.http?.request.method).toBe("GET");
    }

    const replay = await startProxy("replay-strict", cassettePath);
    try {
      const lines = await runHttpScript(replay.url ?? "");
      expect(lines).toEqual(recorded);
      expect(replay.getFailure()).toBeUndefined();
      expect(await readFile(cassettePath, "utf8")).toBe(text);
    } finally {
      await stopMcpProxy(replay);
    }
  });

  it("keeps two live HTTP sessions on separate cassette chains", async () => {
    const cassettePath = await tempCassette();
    const upstream = await startFakeMcpServer();
    const record = await startProxy("record", cassettePath, upstream.url);
    try {
      const first = await initialize(record.url ?? "");
      const second = await initialize(record.url ?? "");
      expect(first.session).toBe("sess-live-1");
      expect(second.session).toBe("sess-live-2");
      await post(record.url ?? "", first.session, tool("set_mode", { mode: "left" }, 2));
      await post(record.url ?? "", second.session, tool("set_mode", { mode: "right" }, 2));
      const left = await post(record.url ?? "", first.session, tool("list", {}, 3));
      const right = await post(record.url ?? "", second.session, tool("list", {}, 3));
      expect(JSON.parse(left.payloads[0] ?? "{}")).toMatchObject({ result: { items: ["left"] } });
      expect(JSON.parse(right.payloads[0] ?? "{}")).toMatchObject({ result: { items: ["right"] } });
    } finally {
      await stopMcpProxy(record);
      await upstream.close();
    }

    const cassette = await readCassette(cassettePath);
    const sessions = cassette.interactions
      .filter((frame) => frame.kind === "mcp")
      .map((frame) => frame.session.id);
    expect(new Set(sessions)).toEqual(new Set(["mcp-1", "mcp-2"]));

    const replay = await startProxy("replay-hybrid", cassettePath);
    try {
      const first = await initialize(replay.url ?? "");
      const second = await initialize(replay.url ?? "");
      expect(first.session).toBe("sess-live-1");
      expect(second.session).toBe("sess-live-2");
      await post(replay.url ?? "", first.session, tool("set_mode", { mode: "left" }, 2));
      await post(replay.url ?? "", second.session, tool("set_mode", { mode: "right" }, 2));
      const left = await post(replay.url ?? "", first.session, tool("list", {}, 3));
      const right = await post(replay.url ?? "", second.session, tool("list", {}, 3));
      expect(JSON.parse(left.payloads[0] ?? "{}")).toMatchObject({ result: { items: ["left"] } });
      expect(JSON.parse(right.payloads[0] ?? "{}")).toMatchObject({ result: { items: ["right"] } });
      expect(replay.getFailure()).toBeUndefined();
    } finally {
      await stopMcpProxy(replay);
    }
  });

  it("fails a divergent tool call loudly and does not contact an upstream", async () => {
    const cassettePath = await tempCassette();
    const upstream = await startFakeMcpServer();
    const record = await startProxy("record", cassettePath, upstream.url);
    try {
      const started = await initialize(record.url ?? "");
      await post(record.url ?? "", started.session, tool("echo", { text: "hello" }, 2));
    } finally {
      await stopMcpProxy(record);
      await upstream.close();
    }

    const replay = await startProxy("replay-strict", cassettePath, "http://127.0.0.1:9/mcp");
    try {
      const started = await initialize(replay.url ?? "");
      const diverged = await post(replay.url ?? "", started.session, tool("echo", { text: "other" }, 2));
      expect(diverged.status).toBe(409);
      expect(diverged.payloads[0]).toContain("Strict replay diverged");
      expect(replay.getFailure()).toBeInstanceOf(CassetteMismatchError);
    } finally {
      await stopMcpProxy(replay);
    }
  });
});

async function runHttpScript(url: string): Promise<string[]> {
  const seen: string[] = [];
  const started = await initialize(url);
  seen.push(...started.payloads);
  const note = await readGet(url, started.session);
  seen.push(note);
  const page = await post(url, started.session, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  expect(JSON.parse(page.payloads[0] ?? "{}")).toMatchObject({ result: { nextCursor: "p2" } });
  seen.push(...page.payloads);
  const progress = await readSse(url, started.session, tool("progress", {}, 3), async () => {});
  expect(progress.some((line) => line.includes("notifications/progress"))).toBe(true);
  expect(progress.some((line) => line.includes("\"done\":true"))).toBe(true);
  seen.push(...progress);
  const asked = await readSse(url, started.session, tool("ask", {}, 4), async (message) => {
    if (message["method"] !== "roots/list") {
      return;
    }
    await post(url, started.session, { jsonrpc: "2.0", id: message["id"], result: { roots: [] } });
  });
  expect(asked.some((line) => line.includes("roots/list"))).toBe(true);
  expect(asked.some((line) => line.includes("\"accepted\":true"))).toBe(true);
  seen.push(...asked);
  const deleted = await fetch(url, { method: "DELETE", headers: { "mcp-session-id": started.session } });
  expect(deleted.status).toBe(204);
  return seen;
}

async function initialize(url: string): Promise<{ session: string; payloads: string[] }> {
  const response = await post(url, undefined, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cassette-test", version: "0" },
    },
  });
  expect(response.status).toBe(200);
  if (response.session === null) {
    throw new Error("initialize did not return Mcp-Session-Id");
  }
  await post(url, response.session, { jsonrpc: "2.0", method: "notifications/initialized" });
  return { session: response.session, payloads: response.payloads };
}

function tool(name: string, args: unknown, id: number): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

async function post(
  url: string,
  session: string | undefined,
  body: unknown,
): Promise<{ status: number; session: string | null; payloads: string[] }> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${SECRET}`,
    "content-type": "application/json",
  };
  if (session !== undefined) {
    headers["mcp-session-id"] = session;
  }
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  return {
    status: response.status,
    session: response.headers.get("mcp-session-id"),
    payloads: payloadsOf(text, response.headers.get("content-type")),
  };
}

async function readGet(url: string, session: string): Promise<string> {
  const controller = new AbortController();
  const response = await fetch(url, {
    method: "GET",
    headers: {
      accept: "text/event-stream",
      authorization: `Bearer ${SECRET}`,
      "mcp-session-id": session,
    },
    signal: controller.signal,
  });
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("GET produced no body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  let data = "";
  const parser = createSseParser((event) => {
    data = event.data;
  });
  while (data.length === 0) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    const text = decoder.decode(chunk.value, { stream: true });
    buffer += text;
    parser.push(text);
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  if (data.length === 0) {
    throw new Error(`GET stream ended without an event: ${buffer}`);
  }
  return data;
}

async function readSse(
  url: string,
  session: string,
  body: unknown,
  onMessage: (message: Record<string, unknown>) => Promise<void>,
): Promise<string[]> {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${SECRET}`,
    "content-type": "application/json",
    "mcp-session-id": session,
  };
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("SSE response had no body");
  }
  const decoder = new TextDecoder();
  const events: string[] = [];
  const parser = createSseParser((event) => {
    events.push(event.data);
  });
  let handled = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    parser.push(decoder.decode(chunk.value, { stream: true }));
    while (handled < events.length) {
      const data = events[handled];
      handled += 1;
      if (data === undefined) {
        continue;
      }
      const message = JSON.parse(data) as Record<string, unknown>;
      if (message["method"] === "roots/list") {
        await onMessage(message);
      }
    }
  }
  parser.end();
  return events;
}

function payloadsOf(text: string, contentType: string | null): string[] {
  if (text.trim().length === 0) {
    return [];
  }
  if (contentType !== null && contentType.includes("text/event-stream")) {
    const events: string[] = [];
    const parser = createSseParser((event) => {
      events.push(event.data);
    });
    parser.push(text);
    parser.end();
    return events;
  }
  return [text];
}

async function startProxy(mode: "record" | "replay-strict" | "replay-hybrid", cassettePath: string, upstream?: string): Promise<McpProxyHandle> {
  return startMcpProxy({
    cassettePath,
    mode,
    transport: "streamable-http",
    listen: { host: "127.0.0.1", port: 0 },
    ...(upstream !== undefined && mode === "record" ? { upstream } : {}),
    recordedAt: "2026-01-01T00:00:00.000Z",
  });
}

async function tempCassette(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cassette-mcp-http-"));
  return join(dir, "session.cassette.json");
}
