import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import OpenAI from "openai";

import { bridgeCommand, fakeHeaders, openaiBaseUrl, reportBench, scenarioId, stringEnv, toolText } from "./shared.js";

const model = process.env["OPENAI_MODEL"] ?? "gpt-4o-mini";
const prompt = `Call read_text_file with path "hello.txt", then call read_text_file with path "note.txt".
Do not call any other tool.
After both tool results, reply with exactly this line and nothing else:
FINAL alpha beta`;

const bridge = bridgeCommand();
const transport = new StdioClientTransport({
  command: bridge.command,
  args: bridge.args,
  env: stringEnv(process.env),
  stderr: "pipe",
});
const mcp = new Client({ name: `cassette-bench-${scenarioId()}`, version: "0.0.0" });
await mcp.connect(transport);

try {
  const listed = await mcp.listTools();
  const tool = listed.tools.find((item) => item.name === "read_text_file");
  if (tool === undefined) {
    throw new Error(`Missing read_text_file. Server has ${listed.tools.map((item) => item.name).join(", ")}`);
  }
  const headers = fakeHeaders();
  const baseURL = openaiBaseUrl();
  const openai = new OpenAI({
    maxRetries: 0,
    timeout: 60_000,
    ...(baseURL !== undefined ? { baseURL } : {}),
    ...(headers !== undefined ? { defaultHeaders: headers } : {}),
  });
  const tools: OpenAI.Chat.ChatCompletionTool[] = [
    {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description ?? tool.name,
        parameters: tool.inputSchema as OpenAI.FunctionParameters,
      },
    },
  ];
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: prompt }];
  let inputTokens = 0;
  let outputTokens = 0;
  let finished = false;
  for (let turn = 0; turn < 6; turn += 1) {
    const response = await openai.chat.completions.create({
      model,
      messages,
      tools,
      tool_choice: "auto",
      parallel_tool_calls: false,
      max_completion_tokens: 128,
      temperature: 0,
      store: false,
    });
    inputTokens += response.usage?.prompt_tokens ?? 0;
    outputTokens += response.usage?.completion_tokens ?? 0;
    const message = response.choices[0]?.message;
    if (message === undefined) {
      throw new Error("OpenAI returned no message");
    }
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      reportBench(message.content ?? "", inputTokens, outputTokens);
      finished = true;
      break;
    }
    messages.push(message);
    for (const call of calls) {
      if (call.type !== "function") {
        throw new Error(`Unsupported tool call type ${call.type}`);
      }
      const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
      const result = await mcp.callTool({ name: call.function.name, arguments: args });
      messages.push({ role: "tool", tool_call_id: call.id, content: toolText(result) });
    }
  }
  if (!finished) {
    throw new Error("tool loop did not finish");
  }
} finally {
  await mcp.close();
}
