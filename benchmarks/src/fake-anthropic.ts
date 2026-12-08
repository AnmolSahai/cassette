import { createServer, type IncomingMessage, type Server } from "node:http";

export interface FakeStep {
  tool?: { name: string; input: Record<string, unknown> };
  text?: string;
}

const PLANS: Record<string, readonly FakeStep[]> = {
  "filesystem-sdk": [
    { tool: { name: "read_text_file", input: { path: "hello.txt" } } },
    { tool: { name: "read_text_file", input: { path: "note.txt" } } },
    { text: "FINAL alpha beta" },
  ],
  "memory-ai": [
    {
      tool: {
        name: "create_entities",
        input: { entities: [{ name: "Ada", entityType: "person", observations: ["keeps cassettes"] }] },
      },
    },
    { tool: { name: "search_nodes", input: { query: "Ada" } } },
    { text: "FINAL Ada keeps cassettes" },
  ],
  "everything-langchain": [
    { tool: { name: "everything_echo", input: { message: "cassette" } } },
    { tool: { name: "everything_get-sum", input: { a: 2, b: 3 } } },
    { text: "FINAL cassette 5" },
  ],
  "http-memory": [
    {
      tool: {
        name: "create_entities",
        input: { entities: [{ name: "Ada", entityType: "person", observations: ["keeps cassettes"] }] },
      },
    },
    { tool: { name: "search_nodes", input: { query: "Ada" } } },
    { text: "FINAL Ada keeps cassettes" },
  ],
  "sequential-sdk": [
    {
      tool: {
        name: "sequentialthinking",
        input: { thought: "one", thoughtNumber: 1, totalThoughts: 2, nextThoughtNeeded: true },
      },
    },
    {
      tool: {
        name: "sequentialthinking",
        input: { thought: "two", thoughtNumber: 2, totalThoughts: 2, nextThoughtNeeded: false },
      },
    },
    { text: "FINAL two" },
  ],
};

export interface FakeAnthropic {
  url: string;
  close(): Promise<void>;
}

export function planFor(scenario: string): readonly FakeStep[] | undefined {
  return PLANS[scenario];
}

/** Scripted Anthropic Messages server. The scenario id arrives in a header, which Cassette does not hash. */
export function startFakeAnthropic(): Promise<FakeAnthropic> {
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const url = req.url ?? "/";
      if (!url.includes("/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not a messages endpoint" } }));
        return;
      }
      const scenario = header(req.headers["x-cassette-bench"]);
      const plan = scenario === undefined ? undefined : PLANS[scenario];
      if (plan === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request", message: "unknown cassette bench scenario" } }));
        return;
      }
      let messages: unknown;
      try {
        messages = (JSON.parse(raw || "{}") as { messages?: unknown }).messages;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid json" } }));
        return;
      }
      const step = plan[toolResultCount(messages)];
      if (step === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "scripted plan exhausted" } }));
        return;
      }
      const index = toolResultCount(messages);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(anthropicMessage(step, index)));
    });
  });
  return listen(server);
}

function anthropicMessage(step: FakeStep, index: number): unknown {
  const usage = { input_tokens: 32, output_tokens: 16 };
  if (step.tool !== undefined) {
    return {
      id: `msg_fake_${index}`,
      type: "message",
      role: "assistant",
      model: "claude-haiku-4-5",
      stop_reason: "tool_use",
      usage,
      content: [
        {
          type: "tool_use",
          id: `toolu_fake_${index}`,
          name: step.tool.name,
          input: step.tool.input,
        },
      ],
    };
  }
  return {
    id: `msg_fake_${index}`,
    type: "message",
    role: "assistant",
    model: "claude-haiku-4-5",
    stop_reason: "end_turn",
    usage,
    content: [{ type: "text", text: step.text ?? "" }],
  };
}

function toolResultCount(messages: unknown): number {
  if (!Array.isArray(messages)) {
    return 0;
  }
  let count = 0;
  for (const message of messages) {
    if (typeof message !== "object" || message === null) {
      continue;
    }
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "tool_result") {
        count += 1;
      }
    }
  }
  return count;
}

function header(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listen(server: Server): Promise<FakeAnthropic> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("fake Anthropic server did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}
