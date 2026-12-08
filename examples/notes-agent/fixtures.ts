import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface NotesFixtures {
  llmBaseUrl: string;
  mcpUrl: string;
  close(): Promise<void>;
}

export async function startNotesFixtures(options: { delayMs?: number; finalText?: string } = {}): Promise<NotesFixtures> {
  const delayMs = options.delayMs ?? 0;
  const finalText = options.finalText ?? "notes.txt says hello";
  const llm = await listen(async (req, res) => {
    await delay(delayMs);
    const body = JSON.parse(await read(req)) as { messages?: unknown[] };
    const followUp = Array.isArray(body.messages) && body.messages.length > 1;
    json(res, followUp ? finalBody(finalText) : toolBody());
  });
  const mcp = await listen(async (req, res) => {
    await delay(delayMs);
    const message = JSON.parse(await read(req)) as { id?: number | string; method?: string };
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
      result: { content: [{ type: "text", text: "hello" }], isError: false },
    });
  });
  return {
    llmBaseUrl: llm.url,
    mcpUrl: mcp.url,
    close: async () => {
      await llm.close();
      await mcp.close();
    },
  };
}

function toolBody(): unknown {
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
              function: { name: "read_file", arguments: "{\"path\":\"notes.txt\"}" },
            },
          ],
        },
      },
    ],
  };
}

function finalBody(text: string): unknown {
  return {
    id: "chatcmpl-notes-2",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
  };
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function json(res: ServerResponse, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

interface Listener {
  url: string;
  close(): Promise<void>;
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<Listener> {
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
