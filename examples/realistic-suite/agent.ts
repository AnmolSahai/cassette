import Anthropic from "@anthropic-ai/sdk";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import OpenAI from "openai";

import { connectStdio, isToolError, readMcpJson, toolText, type StdioServer } from "./mcp.js";
import type { Task } from "./tasks.js";

export interface TaskResult {
  answer: string;
  toolCalls: string[];
}

interface ToolOutcome {
  text: string;
  isError: boolean;
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: unknown;
  client: Client;
}

/**
 * One support-ops turn loop. Cassette sets the provider base URL and
 * CASSETTE_MCP_CONFIG. Replay needs no live key: a dummy is used only as a
 * local header, and strict replay does not forward it.
 */
export async function runTask(task: Task): Promise<TaskResult> {
  const configPath = process.env["CASSETTE_MCP_CONFIG"];
  if (configPath === undefined || configPath.length === 0) {
    throw new Error("realistic-suite needs CASSETTE_MCP_CONFIG. Run it under withCassette or cassette --mcp-config.");
  }
  ensureKey(task);
  const config = await readMcpJson(configPath);
  const clients = await connectAll(config);
  try {
    const byName = await loadTools(clients, task.tools);
    switch (task.provider) {
      case "anthropic":
        return await runAnthropic(task, byName);
      case "openai":
        return await runOpenAI(task, byName);
      default:
        return assertNever(task.provider);
    }
  } finally {
    await Promise.all([...clients.values()].map((client) => client.close()));
  }
}

async function connectAll(config: Record<string, StdioServer>): Promise<Map<string, Client>> {
  const clients = new Map<string, Client>();
  for (const name of ["filesystem", "memory", "everything"]) {
    const server = config[name];
    if (server === undefined) {
      throw new Error(`mcp.json is missing ${name}.`);
    }
    clients.set(name, await connectStdio(name, server));
  }
  return clients;
}

async function loadTools(clients: Map<string, Client>, wanted: readonly string[]): Promise<Map<string, ListedTool>> {
  const found = new Map<string, ListedTool>();
  for (const client of clients.values()) {
    const listed = await client.listTools();
    for (const tool of listed.tools) {
      if (!wanted.includes(tool.name) || found.has(tool.name)) {
        continue;
      }
      found.set(tool.name, {
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        client,
      });
    }
  }
  const missing = wanted.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(`MCP servers are missing tools: ${missing.join(", ")}.`);
  }
  return found;
}

async function runAnthropic(task: Task, byName: Map<string, ListedTool>): Promise<TaskResult> {
  const baseURL = anthropicBaseUrl();
  const anthropic = new Anthropic({
    maxRetries: 0,
    timeout: 60_000,
    ...(baseURL !== undefined ? { baseURL } : {}),
  });
  const tools = anthropicTools(byName, task.tools);
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: task.prompt }];
  const toolCalls: string[] = [];
  for (let turn = 0; turn < task.maxTurns; turn += 1) {
    const response = await anthropic.messages.create({
      model: task.model,
      max_tokens: task.maxTokens,
      thinking: { type: "disabled" },
      tools,
      messages,
    });
    const uses = response.content.filter((block) => block.type === "tool_use");
    if (uses.length === 0) {
      return { answer: textOf(response.content), toolCalls };
    }
    messages.push({ role: "assistant", content: response.content });
    const results = await Promise.all(
      uses.map(async (call) => {
        toolCalls.push(call.name);
        const outcome = await callNamed(byName, call.name, argumentsOf(call.input));
        const block: Anthropic.ToolResultBlockParam = {
          type: "tool_result",
          tool_use_id: call.id,
          content: outcome.text,
          ...(outcome.isError ? { is_error: true } : {}),
        };
        return block;
      }),
    );
    messages.push({ role: "user", content: results });
  }
  throw new Error(`triage loop stopped after ${task.maxTurns} turns (${toolCalls.join(", ")}).`);
}

async function runOpenAI(task: Task, byName: Map<string, ListedTool>): Promise<TaskResult> {
  const baseURL = openaiBaseUrl();
  const openai = new OpenAI({
    maxRetries: 0,
    timeout: 60_000,
    ...(baseURL !== undefined ? { baseURL } : {}),
  });
  const tools = openAiTools(byName, task.tools);
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: task.prompt }];
  const toolCalls: string[] = [];
  for (let turn = 0; turn < task.maxTurns; turn += 1) {
    const response = await openai.chat.completions.create({
      model: task.model,
      messages,
      tools,
      tool_choice: "auto",
      parallel_tool_calls: true,
      max_completion_tokens: task.maxTokens,
      temperature: 0,
      store: false,
    });
    const message = response.choices[0]?.message;
    if (message === undefined) {
      throw new Error("OpenAI returned no message.");
    }
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      return { answer: message.content ?? "", toolCalls };
    }
    messages.push(message);
    const results = await Promise.all(
      calls.map(async (call) => {
        if (call.type !== "function") {
          throw new Error(`Unsupported tool call type ${call.type}.`);
        }
        toolCalls.push(call.function.name);
        const outcome = await callNamed(byName, call.function.name, parseArguments(call.function.arguments));
        return { id: call.id, outcome };
      }),
    );
    for (const result of results) {
      messages.push({ role: "tool", tool_call_id: result.id, content: result.outcome.text });
    }
  }
  throw new Error(`triage loop stopped after ${task.maxTurns} turns (${toolCalls.join(", ")}).`);
}

function anthropicTools(byName: Map<string, ListedTool>, names: readonly string[]): Anthropic.Tool[] {
  return ordered(byName, names).map((tool) => ({
    name: tool.name,
    description: tool.description ?? tool.name,
    input_schema: schemaOf(tool.inputSchema) as Anthropic.Tool.InputSchema,
  }));
}

function openAiTools(byName: Map<string, ListedTool>, names: readonly string[]): OpenAI.Chat.ChatCompletionTool[] {
  return ordered(byName, names).map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description ?? tool.name,
      parameters: schemaOf(tool.inputSchema) as OpenAI.FunctionParameters,
    },
  }));
}

function ordered(byName: Map<string, ListedTool>, names: readonly string[]): ListedTool[] {
  return [...names].sort((left, right) => left.localeCompare(right)).map((name) => {
    const tool = byName.get(name);
    if (tool === undefined) {
      throw new Error(`Tool ${name} disappeared after tools/list.`);
    }
    return tool;
  });
}

async function callNamed(byName: Map<string, ListedTool>, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const tool = byName.get(name);
  if (tool === undefined) {
    return { text: `Unknown tool ${name}.`, isError: true };
  }
  const result = await tool.client.callTool({ name, arguments: args });
  return { text: toolText(result), isError: isToolError(result) };
}

function schemaOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    return { type: "object", properties: {} };
  }
  if (value["type"] === undefined) {
    return { ...value, type: "object" };
  }
  return value;
}

function argumentsOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function parseArguments(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function textOf(content: readonly Anthropic.ContentBlock[]): string {
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function ensureKey(task: Task): void {
  switch (task.provider) {
    case "anthropic":
      fillKey("ANTHROPIC_API_KEY", "sk-ant-replay-does-not-call-out");
      return;
    case "openai":
      fillKey("OPENAI_API_KEY", "sk-replay-does-not-call-out");
      return;
    default:
      assertNever(task.provider);
  }
}

function fillKey(name: string, replayValue: string): void {
  const current = process.env[name];
  if (current !== undefined && current.length > 0) {
    return;
  }
  if (process.env["CASSETTE_MODE"] === "record") {
    throw new Error(`${name} is not set.`);
  }
  process.env[name] = replayValue;
}

function anthropicBaseUrl(): string | undefined {
  const value = process.env["ANTHROPIC_BASE_URL"];
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return value.replace(/\/$/, "");
}

function openaiBaseUrl(): string | undefined {
  const value = process.env["OPENAI_BASE_URL"];
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  const base = value.replace(/\/$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

function assertNever(value: never): never {
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  throw new Error(`Unexpected provider: ${rendered}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
