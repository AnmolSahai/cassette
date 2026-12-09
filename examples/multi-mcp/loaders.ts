import { readFile } from "node:fs/promises";
import { createMCPClient, type MCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { MCPAdapter } from "@langchain/mcp-adapters";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/**
 * Claude Code / Cursor mcp.json. Cassette rewrites this file and points
 * CASSETTE_MCP_CONFIG at the copy, so the agent keeps loading "its" config.
 */
export interface McpJson {
  mcpServers: Record<string, McpServerConfig>;
}

export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; url?: undefined; headers?: undefined }
  | { url: string; headers?: Record<string, string>; command?: undefined; args?: undefined; env?: undefined };

export async function readMcpJson(file = process.env["CASSETTE_MCP_CONFIG"]): Promise<McpJson> {
  if (file === undefined || file.length === 0) {
    throw new Error("Set CASSETTE_MCP_CONFIG, or pass the mcp.json path.");
  }
  const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(parsed) || !isRecord(parsed["mcpServers"])) {
    throw new Error(`${file} must contain mcpServers.`);
  }
  return { mcpServers: parsed["mcpServers"] as McpJson["mcpServers"] };
}

/** Official MCP SDK. Stdio entries spawn whatever command the config names. */
export async function connectOfficial(name: string, server: McpServerConfig): Promise<Client> {
  const client = new Client({ name: `cassette-${name}`, version: "0.0.0" });
  if ("url" in server && server.url !== undefined) {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        ...(server.headers !== undefined ? { requestInit: { headers: server.headers } } : {}),
      }),
    );
    return client;
  }
  const transport = new StdioClientTransport({
    command: server.command,
    ...(server.args !== undefined ? { args: server.args } : {}),
    ...(server.env !== undefined ? { env: server.env } : {}),
    stderr: "pipe",
  });
  // A full stderr pipe blocks the server, and the client then waits until its timeout.
  transport.stderr?.on("data", () => undefined);
  await client.connect(transport);
  return client;
}

/**
 * Vercel AI SDK. `protocolVersionDiscovery: false` keeps the first request as
 * `initialize`, which is what Cassette recorded.
 */
export async function connectAiSdk(name: string, server: McpServerConfig): Promise<MCPClient> {
  if ("url" in server && server.url !== undefined) {
    return createMCPClient({
      name: `cassette-${name}`,
      protocolVersionDiscovery: false,
      transport: {
        type: "http",
        url: server.url,
        ...(server.headers !== undefined ? { headers: server.headers } : {}),
      },
    });
  }
  return createMCPClient({
    name: `cassette-${name}`,
    protocolVersionDiscovery: false,
    transport: new StdioMCPTransport({
      command: server.command,
      ...(server.args !== undefined ? { args: server.args } : {}),
      ...(server.env !== undefined ? { env: server.env } : {}),
      stderr: "pipe",
    }),
  });
}

/** LangChain. One adapter holds every server in the same mcp.json. */
export function connectLangChain(config: McpJson): MCPAdapter {
  const servers: Record<string, StdioLangChain | HttpLangChain> = {};
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if ("url" in server && server.url !== undefined) {
      servers[name] = {
        transport: "http",
        url: server.url,
        ...(server.headers !== undefined ? { headers: server.headers } : {}),
        mode: "legacy",
      };
      continue;
    }
    servers[name] = {
      transport: "stdio",
      command: server.command,
      args: server.args ?? [],
      ...(server.env !== undefined ? { env: server.env } : {}),
      stderr: "pipe",
      mode: "legacy",
    };
  }
  return new MCPAdapter({ servers });
}

interface StdioLangChain {
  transport: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
  stderr: "pipe";
  mode: "legacy";
}

interface HttpLangChain {
  transport: "http";
  url: string;
  headers?: Record<string, string>;
  mode: "legacy";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
