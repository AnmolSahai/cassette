import { createAnthropic } from "@ai-sdk/anthropic";
import { createMCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { generateText, stepCountIs } from "ai";

import { MODEL, aiSdkBaseUrl, bridgeCommand, fakeHeaders, reportBench, scenarioId, stringEnv } from "./shared.js";

const bridge = bridgeCommand();
const mcp = await createMCPClient({
  name: `cassette-bench-${scenarioId()}`,
  version: "0.0.0",
  protocolVersionDiscovery: false,
  maxRetries: 0,
  transport: new StdioMCPTransport({
    command: bridge.command,
    args: bridge.args,
    env: stringEnv(process.env),
    stderr: "pipe",
  }),
});

try {
  const tools = await mcp.tools();
  const createEntities = tools["create_entities"];
  const searchNodes = tools["search_nodes"];
  if (createEntities === undefined || searchNodes === undefined) {
    throw new Error(`Memory server tools missing: ${Object.keys(tools).join(", ")}`);
  }
  const selected = { create_entities: createEntities, search_nodes: searchNodes };
  const headers = fakeHeaders();
  const anthropic = createAnthropic({
    ...(aiSdkBaseUrl() !== undefined ? { baseURL: aiSdkBaseUrl() } : {}),
    ...(headers !== undefined ? { headers } : {}),
  });
  const result = await generateText({
    model: anthropic(MODEL),
    tools: selected,
    stopWhen: stepCountIs(4),
    toolCallConcurrency: 1,
    maxOutputTokens: 256,
    prepareStep: ({ stepNumber }) => ({
      activeTools: stepNumber === 0 ? ["create_entities"] : ["search_nodes"],
    }),
    prompt: `Call create_entities with one entity named "Ada", entityType "person", and observations ["keeps cassettes"].
Then call search_nodes with query "Ada".
Do not call any other tool.
After both tool results, reply with exactly this line and nothing else:
FINAL Ada keeps cassettes`,
  });
  const usage = result.totalUsage;
  reportBench(result.text, usage.inputTokens ?? 0, usage.outputTokens ?? 0);
} finally {
  await mcp.close();
}
