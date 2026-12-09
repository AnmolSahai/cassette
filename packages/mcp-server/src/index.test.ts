import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createCassette, recordInteraction, writeCassette, type Cassette } from "agent-cassette-core";
import { runCli } from "agent-cassette";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { AGENT_SCRIPT, startLlmFixture, startMcpFixture, type Fixture } from "./test-support.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const launcher = fileURLToPath(new URL("./launch.mjs", import.meta.url));
const dogfoodClient = fileURLToPath(new URL("./dogfood-client.mjs", import.meta.url));
const bridge = fileURLToPath(new URL("./stdio-bridge.mjs", import.meta.url));

const directories: string[] = [];
const fixtures: Fixture[] = [];
const serverStderr: Buffer[] = [];

let client: Client;
let transport: StdioClientTransport;

beforeAll(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [launcher],
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk: Buffer) => {
    serverStderr.push(chunk);
  });
  client = new Client({ name: "cassette-mcp-test", version: "0.0.0" });
  try {
    await client.connect(transport);
  } catch (error) {
    const detail = Buffer.concat(serverStderr).toString("utf8");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n${detail}`, { cause: error });
  }
}, 30_000);

afterAll(async () => {
  await client.close();
});

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("cassette MCP tools", () => {
  it("lists the five tools with short descriptions", async () => {
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "diff_cassettes",
      "inspect_cassette",
      "list_cassettes",
      "run_cassette",
      "scaffold_regression_test",
    ]);
    for (const tool of listed.tools) {
      expect(tool.description ?? "", tool.name).toMatch(/\S/);
      expect((tool.description ?? "").length).toBeLessThan(200);
    }
  });

  it("lists, inspects, and diffs cassettes", async () => {
    const dir = await tempDir();
    const left = path.join(dir, "left.cassette.json");
    const right = path.join(dir, "nested", "right.cassette.json");
    const hidden = path.join(dir, "node_modules", "skip.cassette.json");
    await mkdir(path.dirname(right), { recursive: true });
    await mkdir(path.dirname(hidden), { recursive: true });
    await writeCassette(left, sampleCassette("notes.txt", "notes.txt says hello"));
    await writeCassette(right, sampleCassette("other.txt", "notes.txt says goodbye"));
    await writeCassette(hidden, sampleCassette("secret.txt", "hidden"));

    const listed = await tool("list_cassettes", { dir });
    expect(listed.isError).toBe(false);
    const paths = (listed.value["cassettes"] as { path: string }[]).map((entry) => entry.path);
    expect(paths).toContain(left);
    expect(paths).toContain(right);
    expect(paths.join("\n")).not.toContain("node_modules");

    const inspected = await tool("inspect_cassette", { path: left });
    expect(inspected.value["name"]).toBe("notes");
    const trajectory = inspected.value["trajectory"] as { steps: { name: string }[]; finalState: string };
    expect(trajectory.steps.map((step) => step.name)).toContain("read_file");
    expect(trajectory.finalState).toBe("notes.txt says hello");
    const sessions = inspected.value["sessions"] as { id: string }[];
    expect(sessions.map((session) => session.id).sort()).toEqual(["llm:openai", "mcp-1"]);

    const diff = await tool("diff_cassettes", { left, right });
    expect(diff.value["same"]).toBe(false);
    expect(diff.value["text"]).toContain("notes.txt");
    expect(diff.value["text"]).toContain("other.txt");
    expect(diff.value["text"]).toContain("notes.txt says goodbye");

    const same = await tool("diff_cassettes", { left, right: left });
    expect(same.value["same"]).toBe(true);

    const missing = await tool("inspect_cassette", { path: path.join(dir, "missing.cassette.json") });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("missing.cassette.json");
  });

  it("scaffolds a short withCassette regression", async () => {
    const dir = await tempDir();
    const cassette = path.join(dir, "cassettes", "read-notes.cassette.json");
    const out = path.join(dir, "read-notes.test.ts");
    await mkdir(path.dirname(cassette), { recursive: true });
    await writeCassette(cassette, sampleCassette("notes.txt", "notes.txt says hello"));

    const preview = await tool("scaffold_regression_test", { cassette });
    expect(preview.value["lines"]).toBeLessThanOrEqual(12);
    expect(preview.value["source"]).toContain('from "agent-cassette-vitest"');
    expect(preview.value["source"]).toContain('withCassette("read-notes"');
    expect(preview.value["source"]).toContain("notes.txt says hello");
    expect(preview.value["wrote"]).toBe(false);

    const written = await tool("scaffold_regression_test", { cassette, out });
    expect(written.value["wrote"]).toBe(true);
    const source = await readFile(out, "utf8");
    expect(source).toBe(written.value["source"]);
    expect(source).not.toContain("dir:");
    expect(source.trimEnd().split("\n").length).toBeLessThanOrEqual(12);
  });

  it("records, replays, and reports a divergence", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const mcp = await startMcpFixture();
    fixtures.push(llm, mcp);
    const cassette = path.join(dir, "agent.cassette.json");
    const script = path.join(dir, "agent.mjs");
    await writeFile(script, AGENT_SCRIPT);
    const command = [process.execPath, script];

    const recorded = await tool("run_cassette", {
      mode: "record",
      command,
      cassette,
      cwd: dir,
      openaiUpstream: llm.url,
      mcpUpstream: mcp.url,
      description: "reads notes",
    });
    expect(recorded.value["status"], recorded.text).toBe("pass");
    expect(recorded.value["stdout"]).toContain("notes.txt says hello");
    const file = await readFile(cassette, "utf8");
    expect(file).not.toContain("sk-test-cassette-demo-key");
    expect(file).toContain("[REDACTED]");
    expect(file).toContain("read_file");

    const replay = await tool("run_cassette", { mode: "replay", command, cassette, cwd: dir });
    expect(replay.value["status"], replay.text).toBe("pass");
    expect(replay.value["summary"]).toBe("replay matched");
    expect(replay.value["stdout"]).toContain("notes.txt says hello");

    const diverged = await tool("run_cassette", {
      mode: "replay",
      command: [...command, "--diverge"],
      cassette,
      cwd: dir,
    });
    expect(diverged.value["status"], diverged.text).toBe("diverged");
    expect(diverged.value["summary"]).toContain("CASSETTE DIVERGED");
    expect(diverged.text).toContain("other.txt");
  }, 30_000);

  it("reports hybrid pass and a different final state", async () => {
    const dir = await tempDir();
    const llm = await startLlmFixture();
    const other = await startLlmFixture("notes.txt says goodbye");
    const mcp = await startMcpFixture();
    fixtures.push(llm, other, mcp);
    const cassette = path.join(dir, "hybrid.cassette.json");
    const script = path.join(dir, "agent.mjs");
    await writeFile(script, AGENT_SCRIPT);
    const command = [process.execPath, script];
    const recorded = await tool("run_cassette", {
      mode: "record",
      command,
      cassette,
      cwd: dir,
      openaiUpstream: llm.url,
      mcpUpstream: mcp.url,
    });
    expect(recorded.value["status"], recorded.text).toBe("pass");

    const same = await tool("run_cassette", {
      mode: "hybrid",
      command,
      cassette,
      cwd: dir,
      openaiUpstream: llm.url,
    });
    expect(same.value["status"], same.text).toBe("pass");
    expect(same.value["summary"]).toContain("same tool trajectory");

    const drifted = await tool("run_cassette", {
      mode: "hybrid",
      command,
      cassette,
      cwd: dir,
      openaiUpstream: other.url,
    });
    expect(drifted.value["status"], drifted.text).toBe("diverged");
    expect(drifted.text).toContain("different final state");
    expect(drifted.text).toContain("notes.txt says goodbye");
  }, 30_000);
});

describe("dogfood", () => {
  it("records and replays its own MCP session", async () => {
    const dir = await tempDir();
    const sample = path.join(dir, "read-notes.cassette.json");
    await writeCassette(sample, sampleCassette("notes.txt", "notes.txt says hello"));
    const session = path.join(dir, "mcp-session.cassette.json");
    process.env["DOGFOOD_CASSETTE"] = sample;
    process.env["DOGFOOD_DIR"] = dir;
    process.env["CASSETTE_BRIDGE"] = bridge;
    try {
      const recorded = await runCli([
        "record",
        "--cassette",
        session,
        "--cwd",
        dir,
        "--mcp-transport",
        "stdio",
        "--mcp-command",
        process.execPath,
        "--mcp-arg",
        launcher,
        "--",
        process.execPath,
        dogfoodClient,
      ]);
      expect(recorded.exitCode, recorded.stderr).toBe(0);
      expect(recorded.stdout).toContain("notes.txt says hello");
      const file = await readFile(session, "utf8");
      expect(file).toContain('"transport": "stdio"');
      expect(file).toContain("inspect_cassette");
      expect(file).toContain("list_cassettes");

      const replay = await runCli([
        "replay",
        "--cassette",
        session,
        "--cwd",
        dir,
        "--mcp-transport",
        "stdio",
        "--",
        process.execPath,
        dogfoodClient,
      ]);
      expect(replay.exitCode, replay.stderr).toBe(0);
      expect(replay.stderr).toContain("replay-strict");
      expect(replay.stdout).toBe(recorded.stdout);
    } finally {
      delete process.env["DOGFOOD_CASSETTE"];
      delete process.env["DOGFOOD_DIR"];
      delete process.env["CASSETTE_BRIDGE"];
    }
  }, 30_000);
});

describe("agent bundle", () => {
  it("ships the same skill at the repo root and in skills/cassette", async () => {
    const root = await readFile(path.join(repoRoot, "SKILL.md"), "utf8");
    const copy = await readFile(path.join(repoRoot, "skills/cassette/SKILL.md"), "utf8");
    expect(copy).toBe(root);
    expect(root.startsWith("---\n")).toBe(true);
    expect(root).toContain("name: cassette");
    expect(root).toContain("withCassette");
    const description = /description: (.+)/.exec(root)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(40);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it("ships Claude Code and Cursor manifests that point at the server", async () => {
    const plugin = JSON.parse(await readFile(path.join(repoRoot, ".claude-plugin/plugin.json"), "utf8")) as {
      name: string;
    };
    expect(plugin.name).toBe("cassette");
    const claude = JSON.parse(await readFile(path.join(repoRoot, ".mcp.json"), "utf8")) as {
      mcpServers: { cassette: { command: string; args: string[] } };
    };
    expect(claude.mcpServers.cassette.command).toBe("node");
    expect(claude.mcpServers.cassette.args[0]).toContain("packages/mcp-server/dist/bin.js");
    const cursor = JSON.parse(await readFile(path.join(repoRoot, ".cursor/mcp.json"), "utf8")) as {
      mcpServers: { cassette: { args: string[] } };
    };
    expect(cursor.mcpServers.cassette.args[0]).toContain("packages/mcp-server/dist/bin.js");
    const evaluate = await readFile(path.join(repoRoot, "evaluate.md"), "utf8");
    const llms = await readFile(path.join(repoRoot, "llms.txt"), "utf8");
    expect(evaluate).toContain("withCassette");
    expect(evaluate).toContain("replay-hybrid");
    expect(llms.startsWith("# Cassette")).toBe(true);
    expect(llms).toContain("docs/agents.md");
  });
});

async function tool(name: string, args: Record<string, unknown>): Promise<{
  isError: boolean;
  text: string;
  value: Record<string, unknown>;
}> {
  const result = await client.callTool({ name, arguments: args });
  const text = Array.isArray(result.content)
    ? result.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text" && "text" in block)
        .map((block) => block.text)
        .join("")
    : "";
  if (result.isError === true) {
    return { isError: true, text, value: {} };
  }
  return { isError: false, text, value: JSON.parse(text) as Record<string, unknown> };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cassette-mcp-"));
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
