import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCassette } from "agent-cassette-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createCassetteTest, withCassette, type WithCassetteOptions } from "./index.js";

const fixtureOptions: WithCassetteOptions = {};
let dir: string;
let llmUrl = "";
let mcpUrl = "";
let llmServer: ReturnType<typeof createServer> | undefined;
let mcpServer: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agent-cassette-vitest-"));
  fixtureOptions.dir = dir;
  llmUrl = await listen((req, res) => answerLlm(req, res));
  mcpUrl = await listen((req, res) => answerMcp(req, res));
});

afterAll(async () => {
  llmServer?.closeAllConnections();
  mcpServer?.closeAllConnections();
  await Promise.all([closeServer(llmServer), closeServer(mcpServer)]);
  await rm(dir, { recursive: true, force: true });
});

describe("withCassette", () => {
  it("records when the file is missing and replays without the upstream", async () => {
    const answer = await withCassette("read-notes", () => ask(), {
      dir,
      openaiUpstream: llmUrl,
      mcpUpstream: mcpUrl,
    });
    expect(answer).toBe("notes.txt says hello");
    const cassette = await readCassette(path.join(dir, "read-notes.cassette.json"));
    expect(cassette.interactions.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(cassette);
    expect(serialized).not.toContain("sk-vitest-demo-secret");

    const replay = await withCassette("read-notes", () => ask(), {
      dir,
      match: "tools",
      ignoreArgs: ["read_file.path"],
      unorderedReads: true,
      readOnly: ["read_file"],
    });
    expect(replay).toBe("notes.txt says hello");
  });

  it("records over an existing file when CASSETTE_MODE=record", async () => {
    process.env["CASSETTE_MODE"] = "record";
    try {
      const answer = await withCassette("forced", () => ask(), {
        dir,
        openaiUpstream: llmUrl,
        mcpUpstream: mcpUrl,
      });
      expect(answer).toBe("notes.txt says hello");
    } finally {
      delete process.env["CASSETTE_MODE"];
    }
    const again = await withCassette("forced", () => ask(), { dir, mode: "replay-strict" });
    expect(again).toBe("notes.txt says hello");
  });

  it("throws the divergence instead of a generic HTTP error", async () => {
    await expect(withCassette("read-notes", () => ask("other.txt"), { dir })).rejects.toThrow(/CASSETTE DIVERGED/);
  });

  it("injects a tool fault and lets the agent stop instead of failing strict replay", async () => {
    await withCassette("fault-notes", () => ask(), {
      dir,
      openaiUpstream: llmUrl,
      mcpUpstream: mcpUrl,
      record: true,
    });
    const answer = await withCassette("fault-notes", () => askUntilDenied(), {
      dir,
      mode: "replay-strict",
      faults: ["tool:read_file=error:EACCES"],
    });
    expect(answer).toBe("recovered: EACCES");
  });
});

const fixtureTest = createCassetteTest("read-notes", fixtureOptions);

fixtureTest("exposes the replay through a fixture", async ({ cassette }) => {
  expect(cassette.mode).toBe("replay-strict");
  expect(await ask()).toBe("notes.txt says hello");
});

async function ask(file = "notes.txt"): Promise<string> {
  const llm = process.env["OPENAI_BASE_URL"];
  const mcp = process.env["CASSETTE_MCP_URL"];
  if (llm === undefined || mcp === undefined) {
    throw new Error("proxy env was not injected");
  }
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer sk-vitest-demo-secret-value",
  };
  const first = await fetch(`${llm}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: `Read ${file}` }],
    }),
  });
  if (!first.ok) {
    throw new Error(await first.text());
  }
  const firstBody = (await first.json()) as {
    choices: { message: { tool_calls: { id: string; function: { name: string; arguments: string } }[] } }[];
  };
  const call = firstBody.choices[0]?.message.tool_calls[0];
  if (call === undefined) {
    throw new Error("missing tool call");
  }
  const args = JSON.parse(call.function.arguments) as { path: string };
  args.path = file;
  const mcpResponse = await fetch(mcp, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: call.function.name, arguments: args },
    }),
  });
  if (!mcpResponse.ok) {
    throw new Error(await mcpResponse.text());
  }
  const second = await fetch(`${llm}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        { role: "user", content: "Read notes.txt" },
        firstBody.choices[0]?.message,
        { role: "tool", tool_call_id: call.id, content: "hello" },
      ],
    }),
  });
  if (!second.ok) {
    throw new Error(await second.text());
  }
  const secondBody = (await second.json()) as { choices: { message: { content: string } }[] };
  const content = secondBody.choices[0]?.message.content;
  if (content === undefined) {
    throw new Error("missing final content");
  }
  return content;
}

async function askUntilDenied(): Promise<string> {
  const llm = process.env["OPENAI_BASE_URL"];
  const mcp = process.env["CASSETTE_MCP_URL"];
  if (llm === undefined || mcp === undefined) {
    throw new Error("proxy env was not injected");
  }
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer sk-vitest-demo-secret-value",
  };
  const first = await fetch(`${llm}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "Read notes.txt" }] }),
  });
  if (!first.ok) {
    throw new Error(await first.text());
  }
  const firstBody = (await first.json()) as {
    choices: { message: { tool_calls: { id: string; function: { name: string; arguments: string } }[] } }[];
  };
  const call = firstBody.choices[0]?.message.tool_calls[0];
  if (call === undefined) {
    throw new Error("missing tool call");
  }
  const mcpResponse = await fetch(mcp, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: call.function.name, arguments: { path: "notes.txt" } },
    }),
  });
  if (!mcpResponse.ok) {
    throw new Error(await mcpResponse.text());
  }
  const tool = (await mcpResponse.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
  const text = tool.result?.content?.[0]?.text ?? "";
  if (tool.result?.isError === true && text.includes("EACCES")) {
    return "recovered: EACCES";
  }
  return text;
}

async function answerLlm(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await read(req);
  const body = JSON.parse(raw) as { messages?: unknown[] };
  const followUp = Array.isArray(body.messages) && body.messages.length > 1;
  const payload = followUp
    ? { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "notes.txt says hello" } }] }
    : {
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"notes.txt\"}" } },
              ],
            },
          },
        ],
      };
  const text = JSON.stringify(payload);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function answerMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await read(req);
  const message = JSON.parse(raw) as { id?: number };
  const text = JSON.stringify({
    jsonrpc: "2.0",
    id: message.id ?? null,
    result: { content: [{ type: "text", text: "hello" }] },
  });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<string> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  if (llmServer === undefined) {
    llmServer = server;
  } else {
    mcpServer = server;
  }
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function closeServer(server: ReturnType<typeof createServer> | undefined): Promise<void> {
  if (server === undefined) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
