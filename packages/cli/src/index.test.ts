import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCassette, recordInteraction, writeCassette, type Cassette } from "agent-cassette-core";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "./index.js";
import { AGENT_SCRIPT, STDIO_MCP_SCRIPT, startLlmFixture, startMcpFixture, type Fixture } from "./test-support.js";

const directories: string[] = [];
const fixtures: Fixture[] = [];

afterEach(async () => {
  delete process.env["CASSETTE_DIVERGE"];
  delete process.env["CASSETTE_PATH"];
  delete process.env["CASSETTE_MODE"];
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("cassette help", () => {
  it("lists record, replay, diff, and inspect", async () => {
    const result = await runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("cassette record");
    expect(result.stdout).toContain("cassette replay");
    expect(result.stdout).toContain("cassette diff");
    expect(result.stdout).toContain("cassette inspect");
    expect(result.stdout).toContain("--match");
    expect(result.stdout).toContain("--ignore-args");
    expect(result.stdout).toContain("--unordered-reads");
    expect(result.stdout).not.toContain("not implemented");
  });

  it("rejects hybrid match flags unless replay is hybrid", async () => {
    const rejected = await runCli(["replay", "--match", "tools", "--", "node", "agent.js"]);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toContain("replay --hybrid");
    const bad = await runCli(["replay", "--hybrid", "--match", "names", "--", "node", "agent.js"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain("--match must be exact or tools");
  });

  it("rejects an unknown command", async () => {
    const result = await runCli(["nope"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown command");
  });
});

describe("cassette diff and inspect", () => {
  it("prints tool arguments and the final state", async () => {
    const dir = await tempDir();
    const left = path.join(dir, "left.cassette.json");
    const right = path.join(dir, "right.cassette.json");
    await writeCassette(left, sampleCassette("notes.txt", "notes.txt says hello"));
    await writeCassette(right, sampleCassette("other.txt", "notes.txt says goodbye"));

    const diff = await runCli(["diff", left, right]);
    expect(diff.exitCode).toBe(1);
    expect(diff.stdout).toContain("read_file");
    expect(diff.stdout).toContain("notes.txt");
    expect(diff.stdout).toContain("other.txt");
    expect(diff.stdout).toContain("notes.txt says hello");
    expect(diff.stdout).toContain("notes.txt says goodbye");

    const same = await runCli(["diff", left, left]);
    expect(same.exitCode).toBe(0);
    expect(same.stdout).toContain("no differences");

    const names = await runCli(["diff", "--match", "tools", "--no-color", left, right]);
    expect(names.stdout).toContain("final state");
    expect(names.stdout).toContain("notes.txt says goodbye");
    expect(names.exitCode).toBe(1);

    const inspect = await runCli(["inspect", left]);
    expect(inspect.exitCode).toBe(0);
    expect(inspect.stdout).toContain("read_file");
    expect(inspect.stdout).toContain("notes.txt says hello");
    expect(inspect.stdout).toContain("recorded upstream time:");
  });
});

describe("cassette record and replay", () => {
  it("records, replays on a new port, and fails loudly when tool arguments diverge", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const mcp = await startMcpFixture();
    fixtures.push(llm, mcp);
    const cassette = path.join(dir, "agent.cassette.json");
    const script = path.join(dir, "agent.mjs");
    await writeFile(script, AGENT_SCRIPT);

    const recorded = await runCli([
      "record",
      "--cassette",
      cassette,
      "--cwd",
      dir,
      "--openai-upstream",
      llm.url,
      "--mcp-upstream",
      mcp.url,
      "--description",
      "reads notes",
      "--",
      process.execPath,
      script,
    ]);
    expect(recorded.exitCode).toBe(0);
    expect(recorded.stdout.trim()).toBe("notes.txt says hello");
    const file = await readFile(cassette, "utf8");
    expect(file).not.toContain("sk-test-cassette-demo-key");
    expect(file).toContain("[REDACTED]");
    expect(file).toContain("read_file");
    const recordedCassette = JSON.parse(file) as { interactions: { kind: string; request?: { url?: string } }[] };
    expect(recordedCassette.interactions.map((frame) => frame.kind)).toEqual(["llm", "mcp", "llm"]);
    expect(recordedCassette.interactions[0]?.request?.url).toBe("https://api.openai.com/v1/chat/completions");
    await release(llm);
    await release(mcp);

    const replay = await runCli(["replay", "--cassette", cassette, "--", process.execPath, script]);
    expect(replay.stderr).toContain("replay-strict");
    expect(replay.exitCode).toBe(0);
    expect(replay.stdout.trim()).toBe("notes.txt says hello");

    process.env["CASSETTE_DIVERGE"] = "1";
    const diverged = await runCli(["replay", "--strict", "--cassette", cassette, "--", process.execPath, script]);
    expect(diverged.exitCode).toBe(1);
    expect(diverged.stderr).toContain("CASSETTE DIVERGED");
    expect(diverged.stderr).toContain("Closest candidate");
    expect(diverged.stderr).toContain("notes.txt");
    expect(diverged.stderr).toContain("other.txt");
  });

  it("reports hybrid tool trajectory and final state", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const other = await startLlmFixture("notes.txt says goodbye");
    const mcp = await startMcpFixture();
    fixtures.push(llm, other, mcp);
    const cassette = path.join(dir, "hybrid.cassette.json");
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
    expect(recorded.exitCode).toBe(0);

    const same = await runCli([
      "replay",
      "--hybrid",
      "--cassette",
      cassette,
      "--openai-upstream",
      llm.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(same.exitCode).toBe(0);
    expect(same.stderr).toContain("HYBRID REPLAY");
    expect(same.stderr).toContain("same tool trajectory");
    expect(same.stderr).toContain("same final state");

    const drifted = await runCli([
      "replay",
      "--hybrid",
      "--cassette",
      cassette,
      "--openai-upstream",
      other.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(drifted.exitCode).toBe(1);
    expect(drifted.stderr).toContain("HYBRID REPLAY");
    expect(drifted.stderr).toContain("different final state");
    expect(drifted.stderr).toContain("notes.txt says goodbye");

    const wrongTool = await startLlmFixture("notes.txt says hello", "delete_file");
    fixtures.push(wrongTool);
    const wrong = await runCli([
      "replay",
      "--hybrid",
      "--cassette",
      cassette,
      "--openai-upstream",
      wrongTool.url,
      "--",
      process.execPath,
      script,
    ]);
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stderr).toContain("delete_file");
    expect(wrong.stderr).toMatch(/CASSETTE DIVERGED|different tool trajectory/);
  });

  it("names the cassette after the script, or the working directory", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "agent.js"), "process.stdout.write('ok\\n')");
    const byScript = await runCli(["record", "--cwd", dir, "--", process.execPath, "agent.js"]);
    expect(byScript.exitCode).toBe(0);
    expect(await readFile(path.join(dir, "agent.cassette.json"), "utf8")).toContain("agent");

    const bare = await tempDir();
    const byDir = await runCli(["record", "--cwd", bare, "--", process.execPath, "-e", "process.stdout.write('ok')"]);
    expect(byDir.exitCode).toBe(0);
    const expected = path.join(bare, `${path.basename(bare)}.cassette.json`);
    expect(await readFile(expected, "utf8")).toContain(path.basename(bare));
  });

  it("injects proxy URLs into the child", async () => {
    const dir = await tempDir();
    const script = path.join(dir, "env.js");
    await writeFile(
      script,
      "process.stdout.write(process.env.OPENAI_BASE_URL + '\\n' + process.env.CASSETTE_MCP_URL + '\\n' + process.env.CASSETTE_MODE + '\\n')",
    );
    const result = await runCli(["record", "--cwd", dir, "--", process.execPath, script]);
    expect(result.exitCode).toBe(0);
    const [llm, mcp, mode] = result.stdout.trim().split("\n");
    expect(llm).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(mcp).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(mode).toBe("record");
    expect(llm).not.toBe("https://api.openai.com");
  });
});

describe("stdio mcp", () => {
  it("records a newline-delimited stdio exchange", async () => {
    const dir = await tempDir();
    const server = path.join(dir, "server.mjs");
    const client = path.join(dir, "client.mjs");
    await writeFile(server, STDIO_MCP_SCRIPT);
    await writeFile(
      client,
      `import net from "node:net";
const socket = net.connect(Number(process.env.CASSETTE_MCP_STDIO_PORT), "127.0.0.1");
socket.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_file", arguments: { path: "notes.txt" } } }) + "\\n");
socket.on("data", (chunk) => {
  process.stdout.write(chunk);
  socket.end();
});
`,
    );
    const cassette = path.join(dir, "stdio.cassette.json");
    const result = await runCli([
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
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("stdio-hello");
    const file = await readFile(cassette, "utf8");
    expect(file).toContain('"transport": "stdio"');
    expect(file).not.toContain('"http"');
    expect(file).toContain("read_file");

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
    expect(replay.exitCode).toBe(0);
    expect(replay.stdout).toContain("stdio-hello");
    expect(replay.stderr).toContain("replay-strict");
  });
});

describe("cassette signal", () => {
  it("stops the child when the signal aborts", async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    const result = await runCli(
      ["record", "--cwd", dir, "--", process.execPath, "-e", "setInterval(() => {}, 1000)"],
      { signal: controller.signal, onReady: () => controller.abort() },
    );
    expect(result.exitCode).not.toBe(0);
  });
});

describe("cassette proxy", () => {
  it("prints the injected environment and stops when aborted", async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    const result = await runCli(["proxy", "--cwd", dir, "--cassette", path.join(dir, "proxy.cassette.json")], {
      signal: controller.signal,
      onReady: () => controller.abort(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("OPENAI_BASE_URL=http://127.0.0.1:");
    expect(result.stdout).toContain("CASSETTE_MCP_URL=http://127.0.0.1:");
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
  const dir = await mkdtemp(path.join(tmpdir(), "agent-cassette-"));
  directories.push(dir);
  return dir;
}

function sampleCassette(file: string, finalText: string): Cassette {
  const timing = { offsetMs: 0, durationMs: 5 };
  let cassette = createCassette("notes");
  cassette = recordInteraction(cassette, {
    kind: "llm",
    provider: "openai",
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      body: { messages: [{ role: "user", content: "Read notes.txt" }] },
    },
    response: {
      status: 200,
      headers: {},
      body: {
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              tool_calls: [{ function: { name: "read_file", arguments: JSON.stringify({ path: file }) } }],
            },
          },
        ],
      },
    },
    timing,
  });
  cassette = recordInteraction(cassette, {
    kind: "mcp",
    transport: "stdio",
    session: { id: "mcp-1" },
    direction: "client-to-server",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: file } },
    },
    response: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "hello" }] } },
    timing,
  });
  cassette = recordInteraction(cassette, {
    kind: "llm",
    provider: "openai",
    request: {
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {},
      body: { messages: [] },
    },
    response: {
      status: 200,
      headers: {},
      body: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: finalText } }] },
    },
    timing,
  });
  return cassette;
}
