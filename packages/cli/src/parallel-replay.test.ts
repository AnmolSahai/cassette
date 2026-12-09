import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCassette } from "agent-cassette-core";
import { afterEach, describe, expect, it } from "vitest";

import { readBody } from "./http.js";
import { openSession } from "./session.js";

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parallel strict replay", () => {
  it("records overlapping calls once and strict-replays them 50 times in shuffled order", async () => {
    const dir = await tempDir();
    const cassettePath = path.join(dir, "parallel.cassette.json");
    const llm = await startServer(async (req, res) => {
      await delay(40 + Math.floor(Math.random() * 50));
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString("utf8")) as { messages?: { content?: string }[] };
      const prompt = body.messages?.[0]?.content ?? "";
      json(res, {
        id: "chatcmpl-parallel",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: prompt } }],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      });
    });
    const mcp = await startServer(async (req, res) => {
      await delay(40 + Math.floor(Math.random() * 50));
      const raw = await readBody(req);
      const message = JSON.parse(raw.toString("utf8")) as {
        id?: number;
        params?: { name?: string };
      };
      const name = message.params?.name ?? "";
      json(res, {
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: { content: [{ type: "text", text: name }] },
      });
    });

    const recorded = await openSession({
      mode: "record",
      cassettePath,
      openaiUpstream: llm.url,
      mcpUpstream: mcp.url,
    });
    let expected: Record<string, string> = {};
    try {
      expected = await runAgent(recorded.llmBaseUrl, recorded.mcpUrl ?? "", false);
    } finally {
      const closed = await recorded.close(0);
      expect(closed.exitCode, closed.stderr).toBe(0);
    }
    expect(expected).toEqual({
      alpha: "alpha",
      beta: "beta",
      gamma: "gamma",
      delta: "delta",
      "prompt-a": "prompt-a",
      "prompt-b": "prompt-b",
    });
    await closeServer(llm);
    await closeServer(mcp);

    const cassette = await readCassette(cassettePath);
    expect(cassette.version).toBe(1.1);
    expect(cassette.interactions.every((frame) => frame.match.sequence !== undefined)).toBe(true);
    const mcpFrames = cassette.interactions.filter((frame) => frame.kind === "mcp");
    const llmFrames = cassette.interactions.filter((frame) => frame.kind === "llm");
    expect(mcpFrames.length).toBe(4);
    expect(llmFrames.length).toBe(2);
    expect(overlaps(mcpFrames) || overlaps(llmFrames)).toBe(true);

    const failures: string[] = [];
    for (let run = 0; run < 50; run += 1) {
      const replay = await openSession({ mode: "replay-strict", cassettePath });
      try {
        const got = await runAgent(replay.llmBaseUrl, replay.mcpUrl ?? "", true);
        if (JSON.stringify(got) !== JSON.stringify(expected)) {
          failures.push(`run ${run} paired ${JSON.stringify(got)}`);
        }
      } catch (error) {
        failures.push(`run ${run} threw ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        const closed = await replay.close(0);
        if (closed.exitCode !== 0) {
          failures.push(`run ${run} exit ${closed.exitCode}: ${closed.stderr}`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 180_000);
});

const TOOLS = ["alpha", "beta", "gamma", "delta"] as const;
const PROMPTS = ["prompt-a", "prompt-b"] as const;

async function runAgent(llmUrl: string, mcpUrl: string, shuffle: boolean): Promise<Record<string, string>> {
  const calls = [
    ...TOOLS.map((name) =>
      staggered(shuffle, async () => {
        const response = await fetch(mcpUrl, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: name,
            method: "tools/call",
            params: { name, arguments: { label: name } },
          }),
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(text);
        }
        const body = JSON.parse(text) as { result?: { content?: { text?: string }[] } };
        return [name, body.result?.content?.[0]?.text ?? ""] as const;
      }),
    ),
    ...PROMPTS.map((prompt) =>
      staggered(shuffle, async () => {
        const response = await fetch(`${llmUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer sk-test-parallel" },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: prompt }],
          }),
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(text);
        }
        const body = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
        return [prompt, body.choices?.[0]?.message?.content ?? ""] as const;
      }),
    ),
  ];
  return Object.fromEntries(await Promise.all(calls));
}

async function staggered<T>(shuffle: boolean, fn: () => Promise<T>): Promise<T> {
  if (shuffle) {
    await delay(Math.floor(Math.random() * 25));
  }
  return fn();
}

function overlaps(frames: readonly { timing: { offsetMs: number; durationMs: number } }[]): boolean {
  for (const left of frames) {
    for (const right of frames) {
      if (left === right) {
        continue;
      }
      const start = Math.max(left.timing.offsetMs, right.timing.offsetMs);
      const end = Math.min(
        left.timing.offsetMs + left.timing.durationMs,
        right.timing.offsetMs + right.timing.durationMs,
      );
      if (start < end) {
        return true;
      }
    }
  }
  return false;
}

interface Server {
  url: string;
  server: ReturnType<typeof createServer>;
}

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<Server> {
  const server = createServer((req, res) => {
    void handler(req, res).catch((error: unknown) => {
      res.writeHead(500);
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const opened = { url: `http://127.0.0.1:${address.port}`, server };
      servers.push(opened);
      resolve(opened);
    });
  });
}

function closeServer(opened: Server | ReturnType<typeof createServer>): Promise<void> {
  const server = "server" in opened ? opened.server : opened;
  const index = servers.findIndex((item) => item.server === server);
  if (index >= 0) {
    servers.splice(index, 1);
  }
  return new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function json(res: ServerResponse, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cassette-parallel-"));
  directories.push(dir);
  return dir;
}
