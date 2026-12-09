import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isPlainObject } from "./util.js";

export type McpServerConfig =
  | {
      name: string;
      transport: "stdio";
      command: string;
      args: string[];
      env?: Record<string, string>;
    }
  | {
      name: string;
      transport: "streamable-http";
      url: string;
      headers?: Record<string, string>;
    };

export async function readMcpConfig(file: string): Promise<McpServerConfig[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`Could not read MCP config ${file}. ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed["mcpServers"])) {
    throw new Error(`MCP config ${file} must be a JSON object with an mcpServers map.`);
  }
  const servers = parsed["mcpServers"];
  const names = Object.keys(servers);
  if (names.length === 0) {
    throw new Error(`MCP config ${file} has no servers.`);
  }
  return names.map((name) => parseServer(file, name, servers[name]));
}

export function cassetteBridgeCommand(): { command: string; args: string[] } {
  const override = process.env["CASSETTE_BIN"];
  if (override !== undefined && override.length > 0) {
    return { command: process.execPath, args: [override] };
  }
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return { command: process.execPath, args: [path.join(dir, "..", "bridge.mjs")] };
}

export async function writeRewrittenMcpConfig(input: {
  file: string;
  servers: readonly McpServerConfig[];
  endpoints: readonly { name: string; transport: "stdio" | "streamable-http"; port: number; url: string }[];
}): Promise<void> {
  const byName = new Map(input.endpoints.map((endpoint) => [endpoint.name, endpoint]));
  const bridge = cassetteBridgeCommand();
  const mcpServers: Record<string, unknown> = {};
  for (const server of input.servers) {
    const endpoint = byName.get(server.name);
    if (endpoint === undefined) {
      throw new Error(`No proxy was started for MCP server ${server.name}.`);
    }
    if (server.transport === "stdio") {
      mcpServers[server.name] = {
        command: bridge.command,
        args: [...bridge.args, "--server", server.name],
        env: { CASSETTE_MCP_STDIO_PORT: String(endpoint.port) },
      };
      continue;
    }
    mcpServers[server.name] = { url: endpoint.url };
  }
  await mkdir(path.dirname(input.file), { recursive: true });
  await writeFile(input.file, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
}

function parseServer(file: string, name: string, value: unknown): McpServerConfig {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error(`MCP server name "${name}" in ${file} must use letters, numbers, dots, underscores, or hyphens.`);
  }
  if (!isPlainObject(value)) {
    throw new Error(`MCP server "${name}" in ${file} must be an object.`);
  }
  const command = value["command"];
  const url = value["url"];
  const hasCommand = typeof command === "string";
  const hasUrl = typeof url === "string";
  if (hasCommand === hasUrl) {
    throw new Error(`MCP server "${name}" in ${file} needs either command (stdio) or url (streamable HTTP).`);
  }
  if (hasCommand) {
    if (command.length === 0) {
      throw new Error(`MCP server "${name}" in ${file} has an empty command.`);
    }
    return {
      name,
      transport: "stdio",
      command,
      args: stringList(value["args"], `MCP server "${name}" args`),
      ...optionalStringMap(value["env"], `MCP server "${name}" env`),
    };
  }
  if (typeof url !== "string") {
    throw new Error(`MCP server "${name}" in ${file} has an invalid url.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`MCP server "${name}" in ${file} has an invalid url ${url}.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`MCP server "${name}" in ${file} url must be http or https.`);
  }
  const headers = optionalStringMap(value["headers"], `MCP server "${name}" headers`);
  return {
    name,
    transport: "streamable-http",
    url,
    ...(headers.env !== undefined ? { headers: headers.env } : {}),
  };
}

function stringList(value: unknown, label: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return value;
}

function optionalStringMap(value: unknown, label: string): { env?: Record<string, string> } {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value) || Object.values(value).some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be a map of strings.`);
  }
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      env[key] = item;
    }
  }
  return { env };
}
