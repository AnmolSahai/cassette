import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../..");
export const benchRoot = path.join(repoRoot, "benchmarks");

export type BenchTransport = "stdio" | "streamable-http";
export type BenchProvider = "anthropic" | "openai";

export interface Scenario {
  id: string;
  title: string;
  client: string;
  server: string;
  transport: BenchTransport;
  provider: BenchProvider;
  /** Priced model. Anthropic scenarios use the suite model when this is unset. */
  model?: string;
  agent: string;
  /** Stdio server command. Cassette spawns it while recording and does not spawn it on replay. */
  stdio?: { args: string[]; env?: Record<string, string> };
  /** Streamable HTTP server. The runner starts it and points Cassette at its /mcp URL. */
  http?: { args: string[]; env?: Record<string, string> };
}

const filesystem = path.join(benchRoot, "node_modules/@modelcontextprotocol/server-filesystem/dist/index.js");
const memory = path.join(benchRoot, "node_modules/@modelcontextprotocol/server-memory/dist/index.js");
const everything = path.join(benchRoot, "node_modules/@modelcontextprotocol/server-everything/dist/index.js");
const sequential = path.join(benchRoot, "node_modules/@modelcontextprotocol/server-sequential-thinking/dist/index.js");
const files = path.join(benchRoot, "fixtures/files");

export function scenarios(memoryDir: string): Scenario[] {
  const memoryFile = (id: string): string => path.join(memoryDir, `${id}.json`);
  return [
    {
      id: "filesystem-sdk",
      title: "Official Anthropic SDK + MCP SDK, filesystem over stdio",
      client: "@anthropic-ai/sdk + @modelcontextprotocol/sdk",
      server: "@modelcontextprotocol/server-filesystem",
      transport: "stdio",
      provider: "anthropic",
      agent: path.join(benchRoot, "src/agents/filesystem-sdk.ts"),
      stdio: { args: [filesystem, files] },
    },
    {
      id: "memory-ai",
      title: "Vercel AI SDK, knowledge-graph memory over stdio",
      client: "ai + @ai-sdk/anthropic + @ai-sdk/mcp",
      server: "@modelcontextprotocol/server-memory",
      transport: "stdio",
      provider: "anthropic",
      agent: path.join(benchRoot, "src/agents/memory-ai.ts"),
      stdio: { args: [memory], env: { MEMORY_FILE_PATH: memoryFile("memory-ai") } },
    },
    {
      id: "everything-langchain",
      title: "LangChain, everything reference server over stdio",
      client: "@langchain/anthropic + @langchain/mcp-adapters",
      server: "@modelcontextprotocol/server-everything",
      transport: "stdio",
      provider: "anthropic",
      agent: path.join(benchRoot, "src/agents/everything-langchain.ts"),
      stdio: { args: [everything] },
    },
    {
      id: "http-memory",
      title: "Official MCP streamable HTTP client, memory server",
      client: "@anthropic-ai/sdk + @modelcontextprotocol/sdk StreamableHTTP",
      server: "@modelcontextprotocol/server-memory",
      transport: "streamable-http",
      provider: "anthropic",
      agent: path.join(benchRoot, "src/agents/http-memory.ts"),
      http: { args: [memory, "--transport", "streamable-http"], env: { MEMORY_FILE_PATH: memoryFile("http-memory") } },
    },
    {
      id: "sequential-sdk",
      title: "Official Anthropic SDK, sequential thinking over stdio",
      client: "@anthropic-ai/sdk + @modelcontextprotocol/sdk",
      server: "@modelcontextprotocol/server-sequential-thinking",
      transport: "stdio",
      provider: "anthropic",
      agent: path.join(benchRoot, "src/agents/sequential-sdk.ts"),
      stdio: { args: [sequential] },
    },
    {
      id: "openai-filesystem",
      title: "Official OpenAI SDK + MCP SDK, filesystem over stdio",
      client: "openai + @modelcontextprotocol/sdk",
      server: "@modelcontextprotocol/server-filesystem",
      transport: "stdio",
      provider: "openai",
      model: process.env["OPENAI_MODEL"] ?? DEFAULT_OPENAI_MODEL,
      agent: path.join(benchRoot, "src/agents/openai-filesystem.ts"),
      stdio: { args: [filesystem, files] },
    },
  ];
}

export const DEFAULT_MODEL = "claude-haiku-4-5";
export const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
