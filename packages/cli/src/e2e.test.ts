import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { runCli } from "./index.js";
import { AGENT_SCRIPT, startLlmFixture, startMcpFixture, STDIO_MCP_SCRIPT, type Fixture } from "./test-support.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const directories: string[] = [];
const fixtures: Fixture[] = [];

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "tsc", "-b", "tsconfig.build.json", "--pretty", "false"], {
      cwd: root,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`tsc -b exited ${code ?? "null"}`));
    });
  });
}, 120_000);

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("real proxies end to end", () => {
  it("records through the fetch preload and replays through the base-URL proxy with the servers gone", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const mcp = await startMcpFixture();
    fixtures.push(llm, mcp);
    const cassette = path.join(dir, "preload.cassette.json");
    const script = path.join(dir, "agent.mjs");
    await writeFile(script, AGENT_SCRIPT);

    const recorded = await runCli([
      "record",
      "--llm-preload",
      "--cassette",
      cassette,
      "--openai-upstream",
      llm.url,
      "--mcp-upstream",
      mcp.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(recorded.exitCode, recorded.stderr).toBe(0);
    expect(recorded.stdout.trim()).toBe("notes.txt says hello");
    const file = await readFile(cassette, "utf8");
    expect(file).not.toContain("sk-test-cassette-demo-key");
    expect(file).toContain("[REDACTED]");
    const body = JSON.parse(file) as { interactions: { kind: string; request?: { url?: string } }[] };
    expect(body.interactions.map((frame) => frame.kind)).toEqual(["llm", "mcp", "llm"]);
    expect(body.interactions[0]?.request?.url).toBe("https://api.openai.com/v1/chat/completions");
    await release(llm);
    await release(mcp);

    const replay = await runCli(["replay", "--cassette", cassette, "--", process.execPath, script]);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout.trim()).toBe("notes.txt says hello");
  });

  it("replays a base-URL recording through the fetch preload, and hybrid notices a different tool", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const other = await startLlmFixture("notes.txt says hello", "delete_file");
    const mcp = await startMcpFixture();
    fixtures.push(llm, other, mcp);
    const cassette = path.join(dir, "proxy.cassette.json");
    const script = path.join(dir, "agent.mjs");
    await writeFile(script, AGENT_SCRIPT);

    const recorded = await runCli([
      "record",
      "--cassette",
      cassette,
      "--openai-upstream",
      llm.url,
      "--mcp-upstream",
      mcp.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(recorded.exitCode, recorded.stderr).toBe(0);
    await release(llm);
    await release(mcp);

    const replay = await runCli([
      "replay",
      "--llm-preload",
      "--cassette",
      cassette,
      "--",
      process.execPath,
      script,
    ]);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout.trim()).toBe("notes.txt says hello");

    const hybrid = await runCli([
      "replay",
      "--hybrid",
      "--llm-preload",
      "--cassette",
      cassette,
      "--openai-upstream",
      other.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(hybrid.exitCode).toBe(1);
    expect(hybrid.stderr).toContain("delete_file");
    expect(hybrid.stderr).toMatch(/CASSETTE DIVERGED|different tool trajectory/);
  });

  it("records and replays stdio through cassette mcp-bridge", async () => {
    const dir = await tempDir();
    const server = path.join(dir, "server.mjs");
    const client = path.join(dir, "client.mjs");
    await writeFile(server, STDIO_MCP_SCRIPT);
    await writeFile(
      client,
      `import { spawn } from "node:child_process";
const bridge = spawn(process.execPath, [${JSON.stringify(bin)}, "mcp-bridge"], {
  env: process.env,
  stdio: ["pipe", "pipe", "inherit"],
});
bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_file", arguments: { path: "notes.txt" } } }) + "\\n");
bridge.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  bridge.stdin.end();
});
bridge.once("exit", (code) => process.exit(code ?? 0));
`,
    );
    const cassette = path.join(dir, "bridge.cassette.json");
    const recorded = await runCli([
      "record",
      "--cassette",
      cassette,
      "--mcp-transport",
      "stdio",
      "--mcp-command",
      process.execPath,
      "--mcp-arg",
      server,
      "--",
      process.execPath,
      client,
    ]);
    expect(recorded.exitCode, recorded.stderr).toBe(0);
    expect(recorded.stdout).toContain("stdio-hello");
    const file = await readFile(cassette, "utf8");
    expect(file).toContain('"transport": "stdio"');
    expect(file).not.toContain('"http"');

    const replay = await runCli([
      "replay",
      "--cassette",
      cassette,
      "--mcp-transport",
      "stdio",
      "--",
      process.execPath,
      client,
    ]);
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout).toContain("stdio-hello");
  });
});

async function release(fixture: Fixture): Promise<void> {
  const index = fixtures.indexOf(fixture);
  if (index >= 0) {
    fixtures.splice(index, 1);
  }
  await fixture.close();
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cassette-e2e-"));
  directories.push(dir);
  return dir;
}
