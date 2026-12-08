import { ChatAnthropic } from "@langchain/anthropic";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { MCPAdapter } from "@langchain/mcp-adapters";

import { MODEL, anthropicBaseUrl, bridgeCommand, fakeHeaders, reportBench, stringEnv } from "./shared.js";

await main();

async function main(): Promise<void> {
const bridge = bridgeCommand();
const adapter = new MCPAdapter({
  servers: {
    everything: {
      transport: "stdio",
      command: bridge.command,
      args: bridge.args,
      env: stringEnv(process.env),
      stderr: "pipe",
      mode: "legacy",
    },
  },
});

try {
  const discovered = await adapter.listTools();
  const tools = discovered.filter((tool) => tool.name === "echo" || tool.name === "get-sum" || tool.name.endsWith("_echo") || tool.name.endsWith("_get-sum"));
  if (tools.length < 2) {
    throw new Error(`Everything tools missing: ${discovered.map((tool) => tool.name).join(", ")}`);
  }
  const headers = fakeHeaders();
  const model = new ChatAnthropic({
    model: MODEL,
    maxTokens: 256,
    streaming: false,
    thinking: { type: "disabled" },
    ...(anthropicBaseUrl() !== undefined ? { anthropicApiUrl: anthropicBaseUrl() } : {}),
    ...(headers !== undefined ? { clientOptions: { defaultHeaders: headers } } : {}),
  });
  // claude-haiku-4-5 rejects the temperature field. The base class still has a default.
  model.temperature = undefined;
  const bound = model.bindTools(tools);
  const messages: BaseMessage[] = [
    new HumanMessage(`Call everything_echo with message "cassette", then call everything_get-sum with a 2 and b 3.
Do not call any other tool.
After both tool results, reply with exactly this line and nothing else:
FINAL cassette 5`),
  ];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let turn = 0; turn < 6; turn += 1) {
    const reply = await bound.invoke(messages);
    if (!AIMessage.isInstance(reply)) {
      throw new Error("LangChain returned a non-assistant message");
    }
    inputTokens += usageNumber(reply, "input_tokens");
    outputTokens += usageNumber(reply, "output_tokens");
    const calls = reply.tool_calls ?? [];
    if (calls.length === 0) {
      reportBench(typeof reply.content === "string" ? reply.content : JSON.stringify(reply.content), inputTokens, outputTokens);
      return;
    }
    messages.push(reply);
    for (const call of calls) {
      const tool = tools.find((candidate) => candidate.name === call.name);
      if (tool === undefined || call.id === undefined) {
        throw new Error(`No tool for ${call.name ?? "(unnamed)"}`);
      }
      const output = await tool.invoke(call.args);
      messages.push(new ToolMessage({ content: typeof output === "string" ? output : JSON.stringify(output), tool_call_id: call.id }));
    }
  }
  throw new Error("tool loop did not finish");
} finally {
  await adapter.close();
}
}

function usageNumber(message: AIMessage, key: "input_tokens" | "output_tokens"): number {
  const usage = message.usage_metadata;
  if (usage === undefined) {
    return 0;
  }
  if (key === "input_tokens") {
    return usage.input_tokens ?? 0;
  }
  return usage.output_tokens ?? 0;
}
