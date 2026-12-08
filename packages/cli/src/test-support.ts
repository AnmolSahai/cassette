import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { readBody } from "./http.js";

export interface Fixture {
  url: string;
  close(): Promise<void>;
}

export async function startLlmFixture(finalText = "notes.txt says hello", toolName = "read_file"): Promise<Fixture> {
  return listen(async (_req, res) => {
    const raw = await readBody(_req);
    const body = JSON.parse(raw.toString("utf8")) as { messages?: unknown[] };
    const calls = Array.isArray(body.messages) ? body.messages.length : 1;
    const payload = calls > 1 ? finalResponse(finalText) : toolResponse(toolName);
    json(res, payload);
  });
}

export async function startMcpFixture(): Promise<Fixture> {
  return listen(async (req, res) => {
    const raw = await readBody(req);
    const message = JSON.parse(raw.toString("utf8")) as { id?: number | string; method?: string };
    if (message.method === "initialize") {
      json(res, {
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "notes", version: "0.0.0" },
        },
      });
      return;
    }
    json(res, {
      jsonrpc: "2.0",
      id: message.id ?? null,
      result: { content: [{ type: "text", text: "hello" }] },
    });
  });
}

export const AGENT_SCRIPT = `const llm = process.env.OPENAI_BASE_URL;
const mcp = process.env.CASSETTE_MCP_URL;
if (!llm || !mcp) {
  console.error("missing proxy env");
  process.exit(1);
}
const headers = {
  "content-type": "application/json",
  authorization: "Bearer sk-test-cassette-demo-key",
};
const first = await fetch(llm + "/v1/chat/completions", {
  method: "POST",
  headers,
  body: JSON.stringify({
    model: "gpt-4o-mini",
    temperature: 0,
    messages: [{ role: "user", content: "Read notes.txt" }],
  }),
});
if (!first.ok) {
  console.error(await first.text());
  process.exit(1);
}
const firstBody = await first.json();
const call = firstBody.choices[0].message.tool_calls[0];
const args = JSON.parse(call.function.arguments);
if (process.env.CASSETTE_DIVERGE === "1") args.path = "other.txt";
const mcpRes = await fetch(mcp, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: call.function.name, arguments: args },
  }),
});
if (!mcpRes.ok) {
  console.error(await mcpRes.text());
  process.exit(1);
}
const mcpBody = await mcpRes.json();
const text = mcpBody.result.content[0].text;
const second = await fetch(llm + "/v1/chat/completions", {
  method: "POST",
  headers,
  body: JSON.stringify({
    model: "gpt-4o-mini",
    temperature: 0,
    messages: [
      { role: "user", content: "Read notes.txt" },
      firstBody.choices[0].message,
      { role: "tool", tool_call_id: call.id, content: text },
    ],
  }),
});
if (!second.ok) {
  console.error(await second.text());
  process.exit(1);
}
const secondBody = await second.json();
process.stdout.write(secondBody.choices[0].message.content + "\\n");
`;

export const STDIO_MCP_SCRIPT = `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id,
    result: { content: [{ type: "text", text: "stdio-hello" }] },
  }) + "\\n");
});
`;

function toolResponse(toolName: string): unknown {
  return {
    id: "chatcmpl-notes-1",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_read_notes",
              type: "function",
              function: { name: toolName, arguments: "{\"path\":\"notes.txt\"}" },
            },
          ],
        },
      },
    ],
  };
}

function finalResponse(text: string): unknown {
  return {
    id: "chatcmpl-notes-2",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
  };
}

function json(res: ServerResponse, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<Fixture> {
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
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.closeAllConnections();
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}
