import { connectOfficial, readMcpJson, type McpServerConfig } from "./loaders.js";

/**
 * Writes a note. When write_file comes back EACCES, tries a fallback path
 * once, then reports that it recovered instead of crashing.
 */
const configPath = process.env["CASSETTE_MCP_CONFIG"];
if (configPath === undefined || configPath.length === 0) {
  throw new Error("recover needs CASSETTE_MCP_CONFIG. Run it under cassette record or cassette replay --mcp-config.");
}
const config = await readMcpJson(configPath);
const [name, server] = firstServer(config.mcpServers);
const client = await connectOfficial(name, server);

try {
  const first = await client.callTool({
    name: "write_file",
    arguments: { path: "notes.txt", content: "hello" },
  });
  if (denied(first)) {
    const second = await client.callTool({
      name: "write_file",
      arguments: { path: "notes.txt.bak", content: "hello" },
    });
    if (denied(second)) {
      process.stdout.write("recovered: write_file denied (EACCES)\n");
    } else {
      process.stdout.write("recovered: wrote notes.txt.bak\n");
    }
  } else {
    process.stdout.write("wrote notes.txt\n");
  }
} finally {
  await client.close();
}

function firstServer(servers: Record<string, McpServerConfig>): [string, McpServerConfig] {
  const entry = Object.entries(servers)[0];
  if (entry === undefined) {
    throw new Error("mcp.json has no servers.");
  }
  return entry;
}

function denied(result: unknown): boolean {
  if (!isRecord(result) || result["isError"] !== true || !Array.isArray(result["content"])) {
    return false;
  }
  return result["content"].some((block) => isRecord(block) && typeof block["text"] === "string" && block["text"].includes("EACCES"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
