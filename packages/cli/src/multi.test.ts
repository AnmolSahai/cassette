import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { readCassette } from "agent-cassette-core";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "./index.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const STDIO_SERVER = `import { appendFileSync } from "node:fs";
import readline from "node:readline";
if (process.env.CASSETTE_SPAWN_LOG) {
  appendFileSync(process.env.CASSETTE_SPAWN_LOG, process.env.CASSETTE_FIXTURE_NAME + "\\n");
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const result = msg.method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: process.env.CASSETTE_FIXTURE_NAME, version: "0" } }
    : { content: [{ type: "text", text: process.env.CASSETTE_FIXTURE_NAME }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`;

const AGENT = `import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
const configPath = process.env.CASSETTE_MCP_CONFIG;
if (!configPath) {
  console.error("missing CASSETTE_MCP_CONFIG");
  process.exit(1);
}
const config = JSON.parse(await readFile(configPath, "utf8"));
const lines = [];
for (const name of ["filesystem", "memory", "everything"]) {
  const server = config.mcpServers[name];
  const text = server.url ? await httpCall(server.url) : await stdioCall(server);
  lines.push(name + "=" + text);
}
process.stdout.write(lines.join(" ") + "\\n");

async function httpCall(url) {
  await post(url, 1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "multi", version: "0" } });
  const body = await post(url, 2, "tools/call", { name: "read", arguments: { path: "note" } });
  return body.result.content[0].text;
}
async function post(url, id, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
function stdioCall(server) {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "inherit"] });
    let buffer = "";
    const waiters = [];
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const resolveLine = waiters.shift();
        if (resolveLine) resolveLine(JSON.parse(line));
        nl = buffer.indexOf("\\n");
      }
    });
    child.once("error", reject);
    const send = (id, method, params) => new Promise((done) => {
      waiters.push(done);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
    send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "multi", version: "0" } })
      .then(() => send(2, "tools/call", { name: "read", arguments: { path: "note" } }))
      .then((body) => {
        child.stdin.end();
        resolve(body.result.content[0].text);
      })
      .catch(reject);
  });
}
`;

describe("multi-server mcp config", () => {
  it("records one session per server and replays with every server stopped", async () => {
    const dir = await tempDir();
    const server = path.join(dir, "server.mjs");
    const agent = path.join(dir, "agent.mjs");
    const config = path.join(dir, "mcp.json");
    const log = path.join(dir, "spawned.log");
    const cassette = path.join(dir, "multi.cassette.json");
    await writeFile(server, STDIO_SERVER);
    await writeFile(agent, AGENT);
    const http = await listen();
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: process.execPath,
            args: [server],
            env: { CASSETTE_FIXTURE_NAME: "filesystem", CASSETTE_SPAWN_LOG: log },
          },
          memory: {
            command: process.execPath,
            args: [server],
            env: { CASSETTE_FIXTURE_NAME: "memory", CASSETTE_SPAWN_LOG: log },
          },
          everything: { url: http.url },
        },
      }),
    );

    const recorded = await runCli([
      "record",
      "--cwd",
      dir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--",
      process.execPath,
      agent,
    ]);
    expect(recorded.exitCode, recorded.stderr).toBe(0);
    expect(recorded.stdout.trim()).toBe("filesystem=filesystem memory=memory everything=everything");
    const body = JSON.parse(await readFile(cassette, "utf8")) as { interactions: { kind: string; session: { id: string } }[] };
    const sessions = [...new Set(body.interactions.filter((frame) => frame.kind === "mcp").map((frame) => frame.session.id))];
    expect(sessions).toEqual(["filesystem", "memory", "everything"]);
    const rewritten = JSON.parse(await readFile(path.join(dir, ".cassette", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command?: string; args?: string[]; url?: string; env?: Record<string, string> }>;
    };
    expect(rewritten.mcpServers["filesystem"]?.command).toBe(process.execPath);
    expect(rewritten.mcpServers["filesystem"]?.args?.[0]).toMatch(/bridge\.mjs$/);
    expect(rewritten.mcpServers["filesystem"]?.args).toContain("--server");
    expect(rewritten.mcpServers["filesystem"]?.args).toContain("filesystem");
    expect(rewritten.mcpServers["filesystem"]?.args?.join(" ")).not.toContain(server);
    expect(rewritten.mcpServers["everything"]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const spawned = await readFile(log, "utf8");
    expect(spawned.trim().split("\n").sort()).toEqual(["filesystem", "memory"]);
    await http.close();

    const replay = await runCli([
      "replay",
      "--cwd",
      dir,
      "--cassette",
      cassette,
      "--mcp-config",
      config,
      "--",
      process.execPath,
      agent,
    ]);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout.trim()).toBe("filesystem=filesystem memory=memory everything=everything");
    expect(await readFile(log, "utf8")).toBe(spawned);
    const again = await readCassette(cassette);
    expect(again.interactions).toHaveLength(body.interactions.length);
  });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cassette-multi-"));
  directories.push(dir);
  return dir;
}

function listen(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void answer(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}/mcp`,
        close: () =>
          new Promise((done, fail) => {
            server.closeAllConnections();
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string };
  const result =
    message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "everything", version: "0" } }
      : { content: [{ type: "text", text: "everything" }] };
  const payload = JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, result });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}
