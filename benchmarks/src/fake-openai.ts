import { createServer, type IncomingMessage, type Server } from "node:http";

interface FakeStep {
  tool?: { name: string; input: Record<string, unknown> };
  text?: string;
}

const PLANS: Record<string, readonly FakeStep[]> = {
  "openai-filesystem": [
    { tool: { name: "read_text_file", input: { path: "hello.txt" } } },
    { tool: { name: "read_text_file", input: { path: "note.txt" } } },
    { text: "FINAL alpha beta" },
  ],
};

export interface FakeOpenAI {
  url: string;
  close(): Promise<void>;
}

/** Scripted OpenAI Chat Completions server. The scenario id arrives in a header Cassette does not hash. */
export function startFakeOpenAI(): Promise<FakeOpenAI> {
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const url = req.url ?? "/";
      if (!url.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not a chat completions endpoint" } }));
        return;
      }
      const scenario = header(req.headers["x-cassette-bench"]);
      const plan = scenario === undefined ? undefined : PLANS[scenario];
      if (plan === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown cassette bench scenario" } }));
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
      const index = toolMessageCount(messages);
      const step = plan[index];
      if (step === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "scripted plan exhausted" } }));
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "x-request-id": `req_fake_${index}`,
        "openai-request-id": `req_fake_${index}`,
      });
      res.end(JSON.stringify(chatCompletion(step, index)));
    });
  });
  return listen(server);
}

function chatCompletion(step: FakeStep, index: number): unknown {
  const usage = {
    prompt_tokens: 32,
    completion_tokens: 16,
    total_tokens: 48,
  };
  if (step.tool !== undefined) {
    return {
      id: `chatcmpl_fake_${index}`,
      object: "chat.completion",
      created: 1_700_000_000 + index,
      model: "gpt-4o-mini",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `call_fake_${index}`,
                type: "function",
                function: {
                  name: step.tool.name,
                  arguments: JSON.stringify(step.tool.input),
                },
              },
            ],
          },
        },
      ],
      usage,
    };
  }
  return {
    id: `chatcmpl_fake_${index}`,
    object: "chat.completion",
    created: 1_700_000_000 + index,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: step.text ?? "" },
      },
    ],
    usage,
  };
}

function toolMessageCount(messages: unknown): number {
  if (!Array.isArray(messages)) {
    return 0;
  }
  let count = 0;
  for (const message of messages) {
    if (typeof message === "object" && message !== null && (message as { role?: unknown }).role === "tool") {
      count += 1;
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

function listen(server: Server): Promise<FakeOpenAI> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("fake OpenAI server did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => {
              if (err !== undefined) {
                fail(err);
                return;
              }
              done();
            });
          }),
      });
    });
  });
}
