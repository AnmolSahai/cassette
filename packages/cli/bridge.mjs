#!/usr/bin/env node
/* global process */
/**
 * Stdio bridge for one named MCP proxy.
 * The rewritten mcp.json runs: node bridge.mjs --server <name>
 * The port comes from that entry's CASSETTE_MCP_STDIO_PORT, or from
 * CASSETTE_MCP_STDIO_PORTS when the parent environment is passed through.
 */
import { connect } from "node:net";

const server = serverName(process.argv.slice(2));
const port = bridgePort(server);
if (port === undefined) {
  process.stderr.write(
    "CASSETTE_MCP_STDIO_PORT is not set. Start cassette record or cassette replay first.\n",
  );
  process.exit(1);
}

const socket = connect(Number(port), "127.0.0.1");
socket.on("error", (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
socket.on("connect", () => {
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});

function serverName(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--server") {
      continue;
    }
    return argv[index + 1];
  }
  return undefined;
}

function bridgePort(name) {
  if (name !== undefined) {
    const raw = process.env.CASSETTE_MCP_STDIO_PORTS;
    if (raw !== undefined && raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        const value = parsed?.[name];
        if (typeof value === "number" && Number.isInteger(value)) {
          return String(value);
        }
        if (typeof value === "string" && /^\d+$/.test(value)) {
          return value;
        }
      } catch {
        // The per-server env still carries CASSETTE_MCP_STDIO_PORT.
      }
    }
  }
  const single = process.env.CASSETTE_MCP_STDIO_PORT;
  if (single !== undefined && /^\d+$/.test(single)) {
    return single;
  }
  return undefined;
}
