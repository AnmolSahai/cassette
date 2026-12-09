import { CASSETTE_MODES, type CassetteMode } from "agent-cassette-core";

import { assertNever } from "./util.js";

export function childEnv(base: NodeJS.ProcessEnv, injected: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  return { ...env, ...injected };
}

export function pushProcessEnv(injected: Record<string, string>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(injected)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

export function proxyEnv(input: {
  mode: CassetteMode;
  cassettePath: string;
  llmBaseUrl: string;
  mcpTransport: "stdio" | "streamable-http";
  mcpUrl?: string;
  mcpStdioPort?: number;
  /** Rewritten mcp.json. The child loads this instead of its own server list. */
  mcpConfigPath?: string;
  /** JSON map of server name to stdio bridge port, for cassette mcp-bridge --server. */
  mcpStdioPorts?: Readonly<Record<string, number>>;
  /** Fetch preload. Base URLs stay on the public origins so the interceptor can see them. */
  preload?: {
    openaiUpstream: string;
    anthropicUpstream: string;
    recordTo?: string;
    consumedPath?: string;
  };
}): Record<string, string> {
  const openaiBase = input.preload !== undefined ? "https://api.openai.com" : input.llmBaseUrl;
  const anthropicBase = input.preload !== undefined ? "https://api.anthropic.com" : input.llmBaseUrl;
  const env: Record<string, string> = {
    CASSETTE_MODE: input.mode,
    CASSETTE_PATH: input.cassettePath,
    CASSETTE_LLM_BASE_URL: openaiBase,
    OPENAI_BASE_URL: openaiBase,
    ANTHROPIC_BASE_URL: anthropicBase,
    CASSETTE_MCP_TRANSPORT: input.mcpTransport,
  };
  if (input.mcpUrl !== undefined) {
    env["CASSETTE_MCP_URL"] = input.mcpUrl;
  }
  if (input.mcpStdioPort !== undefined) {
    env["CASSETTE_MCP_STDIO_PORT"] = String(input.mcpStdioPort);
  }
  if (input.mcpConfigPath !== undefined) {
    env["CASSETTE_MCP_CONFIG"] = input.mcpConfigPath;
  }
  if (input.mcpStdioPorts !== undefined && Object.keys(input.mcpStdioPorts).length > 0) {
    env["CASSETTE_MCP_STDIO_PORTS"] = JSON.stringify(input.mcpStdioPorts);
  }
  if (input.preload !== undefined) {
    env["CASSETTE_SHARED_WRITER"] = "1";
    env["CASSETTE_UPSTREAM_OPENAI"] = input.preload.openaiUpstream;
    env["CASSETTE_UPSTREAM_ANTHROPIC"] = input.preload.anthropicUpstream;
    if (input.preload.recordTo !== undefined) {
      env["CASSETTE_RECORD_TO"] = input.preload.recordTo;
    }
    if (input.preload.consumedPath !== undefined) {
      env["CASSETTE_CONSUMED_PATH"] = input.preload.consumedPath;
    }
  }
  return env;
}

export function parseCassetteMode(value: string): CassetteMode {
  switch (value) {
    case "record":
    case "replay-strict":
    case "replay-hybrid":
      return value;
    default:
      throw new Error(
        `CASSETTE_MODE must be ${CASSETTE_MODES.join(", ")}. Received "${value}".`,
      );
  }
}

export function modeFromEnv(fallback: CassetteMode): CassetteMode {
  const value = process.env["CASSETTE_MODE"];
  if (value === undefined || value.length === 0) {
    return fallback;
  }
  return parseCassetteMode(value);
}

export function describeMode(mode: CassetteMode): string {
  switch (mode) {
    case "record":
      return "record";
    case "replay-strict":
      return "replay-strict";
    case "replay-hybrid":
      return "replay-hybrid";
    default:
      return assertNever(mode);
  }
}
