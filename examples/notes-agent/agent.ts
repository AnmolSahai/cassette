/**
 * Tiny notes agent. It asks an OpenAI-compatible model to read a file, calls
 * that tool on an MCP server, then returns the model's final answer.
 *
 * `cassette record` / `cassette replay` / `withCassette` set OPENAI_BASE_URL
 * and CASSETTE_MCP_URL. No API key is required for replay.
 */

const MODEL = "gpt-4o-mini";
const PROTOCOL = "2025-06-18";

export interface AgentResult {
  answer: string;
}

export async function runAgent(): Promise<AgentResult> {
  const llmBaseUrl = process.env["OPENAI_BASE_URL"] ?? process.env["CASSETTE_LLM_BASE_URL"];
  const mcpUrl = process.env["CASSETTE_MCP_URL"];
  if (llmBaseUrl === undefined || mcpUrl === undefined) {
    throw new Error("notes-agent needs OPENAI_BASE_URL and CASSETTE_MCP_URL. Run it under cassette record, cassette replay, or withCassette.");
  }

  await mcp(mcpUrl, "initialize", {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: "notes-agent", version: "0.0.0" },
  });

  const first = await chat(llmBaseUrl, [{ role: "user", content: "Read notes.txt and reply with exactly: notes.txt says <contents>" }]);
  const call = toolCall(first);
  const args: unknown = JSON.parse(call.function.arguments);
  const tool = await mcp(mcpUrl, "tools/call", { name: call.function.name, arguments: args });
  const text = toolText(tool);
  const second = await chat(llmBaseUrl, [
    { role: "user", content: "Read notes.txt and reply with exactly: notes.txt says <contents>" },
    messageOf(first),
    { role: "tool", tool_call_id: call.id, content: text },
  ]);
  return { answer: assistantText(second) };
}

async function chat(llmBaseUrl: string, messages: readonly unknown[]): Promise<unknown> {
  const response = await fetch(`${llmBaseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env["OPENAI_API_KEY"] ?? "sk-cassette-demo-not-a-real-key"}`,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a UTF-8 text file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
      ],
      messages,
    }),
  });
  if (!response.ok) {
    throw new Error(`LLM request failed (${response.status}): ${await response.text()}`);
  }
  return response.json() as Promise<unknown>;
}

async function mcp(url: string, method: string, params: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: method === "initialize" ? 1 : 2, method, params }),
  });
  if (!response.ok) {
    throw new Error(`MCP ${method} failed (${response.status}): ${await response.text()}`);
  }
  return response.json() as Promise<unknown>;
}

function toolCall(body: unknown): { id: string; function: { name: string; arguments: string } } {
  if (!isRecord(body) || !Array.isArray(body["choices"])) {
    throw new Error("LLM response did not include choices");
  }
  const choice = body["choices"][0];
  if (!isRecord(choice) || !isRecord(choice["message"]) || !Array.isArray(choice["message"]["tool_calls"])) {
    throw new Error("LLM response did not include a tool call");
  }
  const call = choice["message"]["tool_calls"][0];
  if (!isRecord(call) || typeof call["id"] !== "string" || !isRecord(call["function"])) {
    throw new Error("LLM tool call was incomplete");
  }
  const fn = call["function"];
  if (typeof fn["name"] !== "string" || typeof fn["arguments"] !== "string") {
    throw new Error("LLM tool call was missing a name or arguments");
  }
  return { id: call["id"], function: { name: fn["name"], arguments: fn["arguments"] } };
}

function messageOf(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body["choices"])) {
    throw new Error("LLM response did not include choices");
  }
  const choice = body["choices"][0];
  if (!isRecord(choice) || !isRecord(choice["message"])) {
    throw new Error("LLM response did not include a message");
  }
  return choice["message"];
}

function assistantText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body["choices"])) {
    throw new Error("LLM response did not include choices");
  }
  const choice = body["choices"][0];
  if (!isRecord(choice) || !isRecord(choice["message"]) || typeof choice["message"]["content"] !== "string") {
    throw new Error("LLM response did not include final text");
  }
  return choice["message"]["content"];
}

function toolText(body: unknown): string {
  if (!isRecord(body) || !isRecord(body["result"]) || !Array.isArray(body["result"]["content"])) {
    throw new Error("MCP response did not include result.content");
  }
  const block = body["result"]["content"][0];
  if (!isRecord(block) || typeof block["text"] !== "string") {
    throw new Error("MCP response did not include text");
  }
  return block["text"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
