/* global process */
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

/**
 * Starts one of the official MCP reference servers.
 * Cassette records this process. Replay never launches it.
 */
const servers = {
  filesystem: "@modelcontextprotocol/server-filesystem/dist/index.js",
  memory: "@modelcontextprotocol/server-memory/dist/index.js",
  everything: "@modelcontextprotocol/server-everything/dist/index.js",
};

const name = process.argv[2];
const specifier = name === undefined ? undefined : servers[name];
if (specifier === undefined) {
  process.stderr.write(`Usage: node launch.mjs <filesystem|memory|everything> [args...]\n`);
  process.exit(1);
}

const log = process.env["CASSETTE_SPAWN_LOG"];
if (log !== undefined && log.length > 0) {
  appendFileSync(log, `${name}\n`);
}

const require = createRequire(import.meta.url);
const entry = require.resolve(specifier);
const env = { ...process.env };
if (name === "memory") {
  env["MEMORY_FILE_PATH"] = path.join(os.tmpdir(), `cassette-multi-memory-${process.pid}.jsonl`);
}

const child = spawn(process.execPath, [entry, ...process.argv.slice(3)], {
  stdio: "inherit",
  env,
});
child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
