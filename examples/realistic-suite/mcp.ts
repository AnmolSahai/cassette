import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface StdioServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export async function readMcpJson(file: string): Promise<Record<string, StdioServer>> {
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(parsed) || !isRecord(parsed["mcpServers"])) {
    throw new Error(`${file} must contain mcpServers.`);
  }
  const servers: Record<string, StdioServer> = {};
  for (const [name, value] of Object.entries(parsed["mcpServers"])) {
    if (!isRecord(value) || typeof value["command"] !== "string") {
      throw new Error(`${file} server ${name} needs a stdio command.`);
    }
    const args = value["args"];
    const env = value["env"];
    servers[name] = {
      command: value["command"],
      ...(Array.isArray(args) && args.every((item) => typeof item === "string") ? { args } : {}),
      ...(isStringMap(env) ? { env } : {}),
    };
  }
  return servers;
}

/** Official MCP SDK. The config entry's env is merged with PATH by the SDK. */
export async function connectStdio(name: string, server: StdioServer): Promise<Client> {
  const transport = new StdioClientTransport({
    command: server.command,
    ...(server.args !== undefined ? { args: server.args } : {}),
    ...(server.env !== undefined ? { env: server.env } : {}),
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => undefined);
  const client = new Client({ name: `cassette-realistic-${name}`, version: "0.0.0" });
  await client.connect(transport);
  return client;
}

export function toolText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result["content"])) {
    return JSON.stringify(result);
  }
  const parts: string[] = [];
  for (const block of result["content"]) {
    if (isRecord(block) && typeof block["text"] === "string") {
      parts.push(block["text"]);
      continue;
    }
    parts.push(JSON.stringify(block));
  }
  return parts.join("\n");
}

export function isToolError(result: unknown): boolean {
  return isRecord(result) && result["isError"] === true;
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
