/* global process */
import { appendFileSync, readFileSync } from "node:fs";
import readline from "node:readline";

/**
 * Small stdio stand-ins for the filesystem, memory, and everything reference
 * servers. The official packages declare Node >= 24 and do not answer on the
 * Node 20 CI runner. The tool names match those servers.
 */
const name = process.argv[2];
if (name !== "filesystem" && name !== "memory" && name !== "everything") {
  process.stderr.write("Usage: node servers.mjs <filesystem|memory|everything>\n");
  process.exit(1);
}

const log = process.env["CASSETTE_SPAWN_LOG"];
if (log !== undefined && log.length > 0) {
  appendFileSync(log, `${name}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) {
    return;
  }
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name, version: "0.0.0" },
    });
    return;
  }
  if (message.method === "tools/list") {
    reply(message.id, { tools: [] });
    return;
  }
  if (message.method === "tools/call") {
    reply(message.id, { content: [{ type: "text", text: toolText(name, message.params) }] });
    return;
  }
  reply(message.id, {});
});

function toolText(server, params) {
  const args = params?.arguments ?? {};
  if (server === "filesystem") {
    return readFileSync(String(args.path ?? ""), "utf8").trim();
  }
  if (server === "memory") {
    const entity = Array.isArray(args.entities) ? args.entities[0] : undefined;
    return JSON.stringify({ entities: entity === undefined ? [] : [entity] });
  }
  return `Echo: ${String(args.message ?? "")}`;
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
