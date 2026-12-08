import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  readCassette,
  writeCassette,
  type Cassette,
  type CassetteMode,
  type McpTransport,
  type RedactionRule,
} from "cassette-core";

import { proxyEnv } from "./env.js";
import { stripOrigin } from "./http.js";
import { cassetteNameFromPath } from "./paths.js";
import { CassetteStore, cassetteForRecord, type Divergence } from "./store.js";
import { isPlainObject } from "./util.js";
import { startWiredProxies, type ProxyHandle } from "./wiring.js";

const DEFAULT_OPENAI = "https://api.openai.com";
const DEFAULT_ANTHROPIC = "https://api.anthropic.com";
const DEFAULT_MCP_SESSION = "mcp-1";

export interface SessionOptions {
  mode: CassetteMode;
  cassettePath: string;
  host?: string;
  llmPort?: number;
  mcpPort?: number;
  mcpTransport?: McpTransport;
  mcpCommand?: string;
  mcpArgs?: readonly string[];
  openaiUpstream?: string;
  anthropicUpstream?: string;
  mcpUpstream?: string;
  mcpSessionId?: string;
  rules?: readonly RedactionRule[];
  description?: string;
}

export interface SessionResult {
  exitCode: number;
  stderr: string;
  cassette: Cassette;
  divergence?: Divergence;
  hybridSame?: boolean;
}

export interface CassetteSession {
  mode: CassetteMode;
  cassettePath: string;
  llmBaseUrl: string;
  mcpUrl?: string;
  mcpStdioPort?: number;
  env: Record<string, string>;
  onDivergence(callback: () => void): void;
  close(childStatus?: number, options?: { write?: boolean; allowEmpty?: boolean }): Promise<SessionResult>;
}

export async function openSession(options: SessionOptions): Promise<CassetteSession> {
  const mode = options.mode;
  const existing = mode === "record" ? undefined : await readExisting(options.cassettePath);
  const openaiUpstream = resolveOrigin({
    flag: options.openaiUpstream,
    meta: existing?.meta?.["openaiUpstream"],
    recordEnv: mode === "record" ? process.env["OPENAI_BASE_URL"] : undefined,
    fallback: DEFAULT_OPENAI,
  });
  const anthropicUpstream = resolveOrigin({
    flag: options.anthropicUpstream,
    meta: existing?.meta?.["anthropicUpstream"],
    recordEnv: mode === "record" ? process.env["ANTHROPIC_BASE_URL"] : undefined,
    fallback: DEFAULT_ANTHROPIC,
  });
  const mcpUpstream = options.mcpUpstream ?? (mode === "record" ? undefined : existing?.meta?.["mcpUpstream"]);
  const mcpTransport = options.mcpTransport ?? transportFromMeta(existing) ?? "streamable-http";
  const mcpSessionId = options.mcpSessionId ?? existing?.meta?.["mcpSessionId"] ?? DEFAULT_MCP_SESSION;
  const host = options.host ?? "127.0.0.1";
  const cassette =
    mode === "record"
      ? cassetteForRecord({
          name: cassetteNameFromPath(options.cassettePath),
          description: options.description,
          openaiUpstream,
          anthropicUpstream,
          ...(mcpUpstream !== undefined ? { mcpUpstream } : {}),
          mcpTransport,
          mcpSessionId,
        })
      : existing;
  if (cassette === undefined) {
    throw new Error(`No cassette at ${options.cassettePath}.`);
  }
  const store = new CassetteStore({
    mode,
    cassette,
    rules: options.rules,
    openaiUpstream,
    anthropicUpstream,
    ...(mcpUpstream !== undefined ? { mcpUpstream } : {}),
    mcpTransport,
    mcpSessionId,
  });
  const proxies = await startWiredProxies({
    llm: {
      cassettePath: options.cassettePath,
      mode,
      listen: { host, port: options.llmPort ?? 0 },
      upstreams: { openai: openaiUpstream, anthropic: anthropicUpstream },
    },
    mcp: {
      cassettePath: options.cassettePath,
      mode,
      transport: mcpTransport,
      ...(options.mcpCommand !== undefined ? { command: options.mcpCommand } : {}),
      ...(options.mcpArgs !== undefined ? { args: options.mcpArgs } : {}),
      listen: { host, port: options.mcpPort ?? 0 },
    },
    store,
  });
  const mcpUrl = mcpTransport === "streamable-http" ? `${proxies.mcp.url}/mcp` : undefined;
  const mcpStdioPort = mcpTransport === "stdio" ? proxies.mcp.port : undefined;
  return new OpenSession({
    mode,
    cassettePath: options.cassettePath,
    llmBaseUrl: proxies.llm.url,
    ...(mcpUrl !== undefined ? { mcpUrl } : {}),
    ...(mcpStdioPort !== undefined ? { mcpStdioPort } : {}),
    env: proxyEnv({
      mode,
      cassettePath: options.cassettePath,
      llmBaseUrl: proxies.llm.url,
      mcpTransport,
      ...(mcpUrl !== undefined ? { mcpUrl } : {}),
      ...(mcpStdioPort !== undefined ? { mcpStdioPort } : {}),
    }),
    store,
    llm: proxies.llm,
    mcp: proxies.mcp,
  });
}

interface OpenSessionOptions {
  mode: CassetteMode;
  cassettePath: string;
  llmBaseUrl: string;
  env: Record<string, string>;
  store: CassetteStore;
  llm: ProxyHandle;
  mcp: ProxyHandle;
  mcpUrl?: string;
  mcpStdioPort?: number;
}

class OpenSession implements CassetteSession {
  readonly mode: CassetteMode;
  readonly cassettePath: string;
  readonly llmBaseUrl: string;
  readonly env: Record<string, string>;
  readonly mcpUrl?: string;
  readonly mcpStdioPort?: number;
  private readonly store: CassetteStore;
  private readonly llm: ProxyHandle;
  private readonly mcp: ProxyHandle;
  private result: SessionResult | undefined;

  constructor(options: OpenSessionOptions) {
    this.mode = options.mode;
    this.cassettePath = options.cassettePath;
    this.llmBaseUrl = options.llmBaseUrl;
    this.env = options.env;
    this.store = options.store;
    this.llm = options.llm;
    this.mcp = options.mcp;
    this.mcpUrl = options.mcpUrl;
    this.mcpStdioPort = options.mcpStdioPort;
  }

  onDivergence(callback: () => void): void {
    this.store.setOnDivergence(callback);
  }

  async close(childStatus = 0, options: { write?: boolean; allowEmpty?: boolean } = {}): Promise<SessionResult> {
    if (this.result !== undefined) {
      return this.result;
    }
    await this.llm.close();
    await this.mcp.close();
    const snapshot = this.store.snapshot();
    const write = options.write ?? this.mode === "record";
    if (write && this.mode === "record" && (options.allowEmpty === true || snapshot.interactions.length > 0)) {
      await mkdir(path.dirname(this.cassettePath), { recursive: true });
      await writeCassette(this.cassettePath, snapshot);
    }
    const finished = this.store.finish();
    const lines: string[] = [];
    if (finished.divergence !== undefined) {
      lines.push(`CASSETTE DIVERGED\n${finished.divergence.message}`);
    }
    if (finished.hybridText !== undefined) {
      lines.push(finished.hybridText);
    }
    if (childStatus !== 0) {
      lines.push(`Command exited with status ${childStatus}.`);
    }
    const cassetteFailed = finished.divergence !== undefined || finished.hybridSame === false;
    this.result = {
      exitCode: cassetteFailed ? 1 : childStatus,
      stderr: lines.length > 0 ? `${lines.join("\n\n")}\n` : "",
      cassette: snapshot,
      ...(finished.divergence !== undefined ? { divergence: finished.divergence } : {}),
      ...(finished.hybridSame !== undefined ? { hybridSame: finished.hybridSame } : {}),
    };
    return this.result;
  }
}

async function readExisting(file: string): Promise<Cassette> {
  try {
    return await readCassette(file);
  } catch (error) {
    if (isEnoent(error)) {
      throw new Error(`No cassette at ${file}.\nRecord one with: cassette record -- <command>`);
    }
    throw error;
  }
}

function resolveOrigin(input: { flag?: string; meta?: string; recordEnv?: string; fallback: string }): string {
  if (input.flag !== undefined && input.flag.length > 0) {
    return stripOrigin(input.flag);
  }
  if (input.recordEnv !== undefined && input.recordEnv.length > 0) {
    return stripOrigin(input.recordEnv);
  }
  if (input.meta !== undefined && input.meta.length > 0) {
    return stripOrigin(input.meta);
  }
  return input.fallback;
}

function transportFromMeta(cassette: Cassette | undefined): McpTransport | undefined {
  const value = cassette?.meta?.["mcpTransport"];
  if (value === "stdio" || value === "streamable-http") {
    return value;
  }
  return undefined;
}

function isEnoent(error: unknown): boolean {
  return isPlainObject(error) && error["code"] === "ENOENT";
}
