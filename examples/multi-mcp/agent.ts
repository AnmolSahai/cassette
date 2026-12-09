import { fileURLToPath } from "node:url";

import { connectOfficial, readMcpJson } from "./loaders.js";

/**
 * One agent, three MCP servers. The only Cassette-specific line is reading
 * CASSETTE_MCP_CONFIG, which falls back to this directory's mcp.json.
 */
const configPath = process.env["CASSETTE_MCP_CONFIG"] ?? fileURLToPath(new URL("./mcp.json", import.meta.url));
const note = fileURLToPath(new URL("./fixtures/note.txt", import.meta.url));
const config = await readMcpJson(configPath);

const filesystem = await connectOfficial("filesystem", requireServer(config.mcpServers, "filesystem"));
const memory = await connectOfficial("memory", requireServer(config.mcpServers, "memory"));
const everything = await connectOfficial("everything", requireServer(config.mcpServers, "everything"));

try {
  const file = textOf(await filesystem.callTool({ name: "read_text_file", arguments: { path: note } }));
  const graph = textOf(
    await memory.callTool({
      name: "create_entities",
      arguments: {
        entities: [{ name: "Ada", entityType: "person", observations: ["keeps cassettes"] }],
      },
    }),
  );
  const echo = textOf(await everything.callTool({ name: "echo", arguments: { message: "cassette" } }));
  process.stdout.write(`filesystem ${firstLine(file)}\nmemory ${graph.includes("Ada") ? "Ada" : graph}\neverything ${firstLine(echo)}\n`);
} finally {
  await Promise.all([filesystem.close(), memory.close(), everything.close()]);
}

function requireServer<T>(servers: Record<string, T>, name: string): T {
  const server = servers[name];
  if (server === undefined) {
    throw new Error(`mcp.json is missing ${name}.`);
  }
  return server;
}

function textOf(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result["content"])) {
    return JSON.stringify(result);
  }
  const block = result["content"][0];
  if (!isRecord(block) || typeof block["text"] !== "string") {
    return JSON.stringify(result);
  }
  return block["text"];
}

function firstLine(text: string): string {
  const line = text.split("\n").find((item) => item.trim().length > 0);
  return line?.trim() ?? text.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
