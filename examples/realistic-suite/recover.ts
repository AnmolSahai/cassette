import { connectStdio, isToolError, readMcpJson, toolText } from "./mcp.js";

/**
 * Writes a handoff note. When write_file comes back EACCES, tries a fallback
 * path once, then reports that it recovered instead of crashing.
 */
const configPath = process.env["CASSETTE_MCP_CONFIG"];
if (configPath === undefined || configPath.length === 0) {
  throw new Error("recover needs CASSETTE_MCP_CONFIG. Run it under cassette record or cassette replay --mcp-config.");
}
const config = await readMcpJson(configPath);
const filesystem = config["filesystem"];
if (filesystem === undefined) {
  throw new Error("mcp.json is missing filesystem.");
}
const client = await connectStdio("filesystem", filesystem);

try {
  const first = await client.callTool({
    name: "write_file",
    arguments: { path: "out/note.txt", content: "hello\n" },
  });
  if (denied(first)) {
    const second = await client.callTool({
      name: "write_file",
      arguments: { path: "out/note.txt.bak", content: "hello\n" },
    });
    if (denied(second)) {
      process.stdout.write("recovered: write_file denied (EACCES)\n");
    } else {
      process.stdout.write("recovered: wrote out/note.txt.bak\n");
    }
  } else {
    process.stdout.write("wrote out/note.txt\n");
  }
} finally {
  await client.close();
}

function denied(result: unknown): boolean {
  return isToolError(result) && toolText(result).includes("EACCES");
}
