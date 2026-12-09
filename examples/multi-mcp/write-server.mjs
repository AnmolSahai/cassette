/* global process */
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const log = process.env["CASSETTE_SPAWN_LOG"];
if (log !== undefined && log.length > 0) {
  appendFileSync(log, "write\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) {
    return;
  }
  if (message.method === "initialize") {
    write({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "write", version: "0.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/call" && message.params?.name === "write_file") {
    const file = message.params.arguments?.path ?? "file";
    write({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: `wrote ${file}` }] },
    });
    return;
  }
  write({ jsonrpc: "2.0", id: message.id, result: {} });
});

function write(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
