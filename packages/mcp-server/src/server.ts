import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { diffCassetteFiles, inspectCassetteFile, listCassettes, runCassette, type RunMode } from "./handlers.js";
import { scaffoldRegressionTest } from "./scaffold.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

export function createCassetteServer(): McpServer {
  const server = new McpServer({ name: "cassette", version: "0.0.0" });

  server.registerTool(
    "list_cassettes",
    {
      description: "List .cassette.json files under a directory. Skips node_modules, dist, coverage, and .git.",
      inputSchema: {
        dir: z.string().optional().describe("Directory to search. Default: server cwd."),
      },
      annotations: READ_ONLY,
    },
    async ({ dir }) => call(() => listCassettes(dir)),
  );

  server.registerTool(
    "inspect_cassette",
    {
      description: "Sessions, tool trajectory, and final state of one cassette.",
      inputSchema: {
        path: z.string().describe("Path to a .cassette.json file."),
      },
      annotations: READ_ONLY,
    },
    async ({ path }) => call(() => inspectCassetteFile(path)),
  );

  server.registerTool(
    "diff_cassettes",
    {
      description: "Compare the tool trajectory and final state of two cassettes.",
      inputSchema: {
        left: z.string().describe("First .cassette.json path."),
        right: z.string().describe("Second .cassette.json path."),
      },
      annotations: READ_ONLY,
    },
    async ({ left, right }) => call(() => diffCassetteFiles(left, right)),
  );

  server.registerTool(
    "run_cassette",
    {
      description: "Run a command in record, replay, or hybrid mode. Returns status pass, diverged, or failed.",
      inputSchema: {
        mode: z.enum(["record", "replay", "hybrid"]).describe("record writes. replay is strict and offline. hybrid keeps MCP offline and calls the LLM live."),
        command: z.array(z.string()).min(1).describe("Argv. First entry is the executable. No shell."),
        cassette: z.string().optional().describe("Cassette path. Default: <cwd>/<script>.cassette.json."),
        cwd: z.string().optional().describe("Working directory for the command and the default cassette path."),
        openaiUpstream: z.string().optional().describe("OpenAI base URL for record or hybrid."),
        anthropicUpstream: z.string().optional().describe("Anthropic base URL for record or hybrid."),
        mcpUpstream: z.string().optional().describe("Upstream MCP HTTP URL. Required when recording streamable HTTP."),
        mcpTransport: z.enum(["stdio", "streamable-http"]).optional().describe("Default streamable-http."),
        mcpCommand: z.string().optional().describe("MCP server executable for a stdio record."),
        mcpArgs: z.array(z.string()).optional().describe("Arguments for mcpCommand. None may start with a dash."),
        mcpConfig: z.string().optional().describe("mcp.json path. One proxy per named server. Replay does not start them."),
        fault: z.array(z.string()).optional().describe("Replay fault specs, such as tool:write_file=error:EACCES or llm=ratelimit. Repeat by sending several."),
        description: z.string().optional().describe("Stored on the cassette when recording."),
        timeoutMs: z.number().int().optional().describe("Kill the command after this many milliseconds. Default 120000. Max 600000."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      call(() =>
        runCassette({
          mode: args.mode as RunMode,
          command: args.command,
          ...(args.cassette !== undefined ? { cassette: args.cassette } : {}),
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.openaiUpstream !== undefined ? { openaiUpstream: args.openaiUpstream } : {}),
          ...(args.anthropicUpstream !== undefined ? { anthropicUpstream: args.anthropicUpstream } : {}),
          ...(args.mcpUpstream !== undefined ? { mcpUpstream: args.mcpUpstream } : {}),
          ...(args.mcpTransport !== undefined ? { mcpTransport: args.mcpTransport } : {}),
          ...(args.mcpCommand !== undefined ? { mcpCommand: args.mcpCommand } : {}),
          ...(args.mcpArgs !== undefined ? { mcpArgs: args.mcpArgs } : {}),
          ...(args.mcpConfig !== undefined ? { mcpConfig: args.mcpConfig } : {}),
          ...(args.fault !== undefined ? { fault: args.fault } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        }),
      ),
  );

  server.registerTool(
    "scaffold_regression_test",
    {
      description: "Write a short Vitest test that replays one cassette offline with withCassette().",
      inputSchema: {
        cassette: z.string().describe("Path to the .cassette.json to freeze."),
        out: z.string().optional().describe("Write the test to this path. Omit to return source only."),
        agentModule: z.string().optional().describe("Import specifier. Default ./agent.js."),
        exportName: z.string().optional().describe("Named export to call. Default runAgent. It should return { answer }."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) =>
      call(() =>
        scaffoldRegressionTest({
          cassette: args.cassette,
          ...(args.out !== undefined ? { out: args.out } : {}),
          ...(args.agentModule !== undefined ? { agentModule: args.agentModule } : {}),
          ...(args.exportName !== undefined ? { exportName: args.exportName } : {}),
        }),
      ),
  );

  return server;
}

export async function serveStdio(): Promise<void> {
  const server = createCassetteServer();
  await server.connect(new StdioServerTransport());
}

async function call(fn: () => Promise<unknown>): Promise<
  | ReturnType<typeof toolResult>
  | { isError: true; content: [{ type: "text"; text: string }] }
> {
  try {
    return toolResult(await fn());
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    };
  }
}

function toolResult(value: unknown): {
  content: [{ type: "text"; text: string }];
  structuredContent: Record<string, unknown>;
} {
  const structured = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  return {
    content: [{ type: "text", text: `${JSON.stringify(structured, null, 2)}\n` }],
    structuredContent: structured,
  };
}
