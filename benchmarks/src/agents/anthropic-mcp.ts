import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { MODEL, anthropicBaseUrl, bridgeCommand, fakeHeaders, reportBench, requireEnv, scenarioId, stringEnv, toolText } from "./shared.js";

export async function runStdio(wanted: readonly string[], prompt: string): Promise<void> {
  const bridge = bridgeCommand();
  const transport = new StdioClientTransport({
    command: bridge.command,
    args: bridge.args,
    env: stringEnv(process.env),
    stderr: "pipe",
  });
  await runTransport(transport, wanted, prompt);
}

export async function runHttp(wanted: readonly string[], prompt: string): Promise<void> {
  const transport = new StreamableHTTPClientTransport(new URL(requireEnv("CASSETTE_MCP_URL")));
  await runTransport(transport, wanted, prompt);
}

async function runTransport(transport: Transport, wanted: readonly string[], prompt: string): Promise<void> {
  const client = new Client({ name: `cassette-bench-${scenarioId()}`, version: "0.0.0" });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const wantedSet = new Set(wanted);
    const tools: Anthropic.Tool[] = listed.tools
      .filter((tool) => wantedSet.has(tool.name))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? tool.name,
        input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
      }));
    if (tools.length !== wanted.length) {
      throw new Error(`Missing MCP tools. Wanted ${wanted.join(", ")}. Server has ${listed.tools.map((tool) => tool.name).join(", ")}`);
    }
    const headers = fakeHeaders();
    const anthropic = new Anthropic({
      ...(anthropicBaseUrl() !== undefined ? { baseURL: anthropicBaseUrl() } : {}),
      ...(headers !== undefined ? { defaultHeaders: headers } : {}),
    });
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
    let inputTokens = 0;
    let outputTokens = 0;
    for (let turn = 0; turn < 6; turn += 1) {
      const response = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 256,
        thinking: { type: "disabled" },
        tools,
        messages,
      });
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      const toolUses = response.content.filter((block) => block.type === "tool_use");
      if (toolUses.length === 0) {
        const text = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("");
        reportBench(text, inputTokens, outputTokens);
        return;
      }
      messages.push({ role: "assistant", content: response.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of toolUses) {
        const result = await client.callTool({
          name: call.name,
          arguments: call.input as Record<string, unknown>,
        });
        results.push({ type: "tool_result", tool_use_id: call.id, content: toolText(result) });
      }
      messages.push({ role: "user", content: results });
    }
    throw new Error("tool loop did not finish");
  } finally {
    await client.close();
  }
}
