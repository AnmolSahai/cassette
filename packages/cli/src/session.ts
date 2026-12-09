import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CassetteJournal,
  createCassette,
  readCassette,
  writeCassette,
  type Cassette,
  type CassetteMode,
  type CassetteSink,
  type McpTransport,
  type RedactionRule,
} from "agent-cassette-core";

import { proxyEnv } from "./env.js";
import { stripOrigin } from "./http.js";
import { cassetteNameFromPath } from "./paths.js";
import { CassetteStore, cassetteForRecord, type Divergence } from "./store.js";
import type { HybridReplayOptions } from "./trajectory.js";
import { isPlainObject } from "./util.js";
import { llmPreloadPath, startWiredProxies, type ProxyHandle } from "./wiring.js";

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
  /** Patch the child with the fetch preload instead of the LLM base-URL proxy. */
  llmPreload?: boolean;
  /** Applied when `mode` is `replay-hybrid`. Exact matching is the default. */
  hybrid?: HybridReplayOptions;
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
  /** Set when the child should load the fetch preload instead of using the HTTP proxy. */
  preloadPath?: string;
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
  const preload = options.llmPreload === true;
  const sharedRecord = preload && mode === "record";
  if (sharedRecord) {
    await mkdir(path.dirname(options.cassettePath), { recursive: true });
    await writeCassette(options.cassettePath, cassette);
  }
  const journal = await CassetteJournal.create({
    cassette,
    ...(mode === "record" ? { path: options.cassettePath, sharedFile: sharedRecord } : {}),
    ...(options.rules !== undefined ? { rules: options.rules } : {}),
  });
  const live = await openLiveJournal(mode, cassette.name, preload, options.rules);
  const consumedPath = preload
    ? path.join(tmpdir(), `cassette-llm-consumed-${process.pid}-${Date.now()}.json`)
    : undefined;
  const store = new CassetteStore({
    mode,
    cassette,
    ...(options.hybrid !== undefined ? { compare: options.hybrid } : {}),
  });
  const rules = options.rules;
  const fail = (error: Error): void => {
    store.diverge(error.message);
  };
  const proxies = await startWiredProxies({
    ...(preload
      ? {}
      : {
          llm: {
            cassettePath: options.cassettePath,
            mode,
            listen: { host, port: options.llmPort ?? 0 },
            upstreams: { openai: openaiUpstream, anthropic: anthropicUpstream },
            sink: mode === "replay-hybrid" ? live?.journal : journal,
            ...(rules !== undefined ? { rules } : {}),
            name: cassette.name,
            ...(cassette.meta !== undefined ? { meta: cassette.meta } : {}),
            onFailure: fail,
          },
        }),
    mcp: {
      cassettePath: options.cassettePath,
      mode,
      transport: mcpTransport,
      ...(options.mcpCommand !== undefined ? { command: options.mcpCommand } : {}),
      ...(options.mcpArgs !== undefined ? { args: options.mcpArgs } : {}),
      listen: { host, port: options.mcpPort ?? 0 },
      ...(mcpUpstream !== undefined ? { upstream: mcpUpstream } : {}),
      sessionId: mcpSessionId,
      sink: journal,
      ...(live !== undefined ? { observeSink: live.journal } : {}),
      ...(rules !== undefined ? { rules } : {}),
      name: cassette.name,
      recordedAt: null,
      onFailure: fail,
    },
  });
  const preloadPath = preload ? llmPreloadPath() : undefined;
  const llmBaseUrl = preload ? DEFAULT_OPENAI : proxies.llm.url;
  const mcpUrl = mcpTransport === "streamable-http" ? proxies.mcp.url : undefined;
  const mcpStdioPort = mcpTransport === "stdio" ? proxies.mcp.port : undefined;
  return new OpenSession({
    mode,
    cassettePath: options.cassettePath,
    llmBaseUrl,
    ...(preloadPath !== undefined ? { preloadPath } : {}),
    ...(mcpUrl !== undefined ? { mcpUrl } : {}),
    ...(mcpStdioPort !== undefined ? { mcpStdioPort } : {}),
    env: proxyEnv({
      mode,
      cassettePath: options.cassettePath,
      llmBaseUrl,
      mcpTransport,
      ...(mcpUrl !== undefined ? { mcpUrl } : {}),
      ...(mcpStdioPort !== undefined ? { mcpStdioPort } : {}),
      ...(preload
        ? {
            preload: {
              openaiUpstream,
              anthropicUpstream,
              ...(live?.path !== undefined ? { recordTo: live.path } : {}),
              ...(consumedPath !== undefined ? { consumedPath } : {}),
            },
          }
        : {}),
    }),
    store,
    journal,
    sharedRecord,
    llm: proxies.llm,
    mcp: proxies.mcp,
    ...(live !== undefined ? { liveJournal: live.journal, livePath: live.path } : {}),
    ...(consumedPath !== undefined ? { consumedPath } : {}),
  });
}

interface LiveJournal {
  journal: CassetteJournal;
  path?: string;
}

async function openLiveJournal(
  mode: CassetteMode,
  name: string,
  preload: boolean,
  rules: readonly RedactionRule[] | undefined,
): Promise<LiveJournal | undefined> {
  if (mode !== "replay-hybrid") {
    return undefined;
  }
  const cassette = createCassette(`${name}-live`);
  if (!preload) {
    return {
      journal: await CassetteJournal.create({
        cassette,
        ...(rules !== undefined ? { rules } : {}),
      }),
    };
  }
  const livePath = path.join(tmpdir(), `cassette-live-${process.pid}-${Date.now()}.cassette.json`);
  return {
    path: livePath,
    journal: await CassetteJournal.create({
      cassette,
      path: livePath,
      sharedFile: true,
      ...(rules !== undefined ? { rules } : {}),
    }),
  };
}

interface OpenSessionOptions {
  mode: CassetteMode;
  cassettePath: string;
  llmBaseUrl: string;
  env: Record<string, string>;
  store: CassetteStore;
  journal: CassetteSink;
  sharedRecord: boolean;
  llm: ProxyHandle;
  mcp: ProxyHandle;
  preloadPath?: string;
  mcpUrl?: string;
  mcpStdioPort?: number;
  liveJournal?: CassetteSink;
  livePath?: string;
  consumedPath?: string;
}

class OpenSession implements CassetteSession {
  readonly mode: CassetteMode;
  readonly cassettePath: string;
  readonly llmBaseUrl: string;
  readonly env: Record<string, string>;
  readonly preloadPath?: string;
  readonly mcpUrl?: string;
  readonly mcpStdioPort?: number;
  private readonly store: CassetteStore;
  private readonly journal: CassetteSink;
  private readonly sharedRecord: boolean;
  private readonly llm: ProxyHandle;
  private readonly mcp: ProxyHandle;
  private readonly liveJournal: CassetteSink | undefined;
  private readonly livePath: string | undefined;
  private readonly consumedPath: string | undefined;
  private result: SessionResult | undefined;

  constructor(options: OpenSessionOptions) {
    this.mode = options.mode;
    this.cassettePath = options.cassettePath;
    this.llmBaseUrl = options.llmBaseUrl;
    this.env = options.env;
    this.preloadPath = options.preloadPath;
    this.store = options.store;
    this.journal = options.journal;
    this.sharedRecord = options.sharedRecord;
    this.llm = options.llm;
    this.mcp = options.mcp;
    this.mcpUrl = options.mcpUrl;
    this.mcpStdioPort = options.mcpStdioPort;
    this.liveJournal = options.liveJournal;
    this.livePath = options.livePath;
    this.consumedPath = options.consumedPath;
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
    await this.journal.flush();
    await this.liveJournal?.flush();
    const snapshot = this.sharedRecord ? await readCassette(this.cassettePath) : await this.journal.reload();
    const write = options.write ?? this.mode === "record";
    if (write && this.mode === "record" && (options.allowEmpty === true || snapshot.interactions.length > 0)) {
      await mkdir(path.dirname(this.cassettePath), { recursive: true });
      await writeCassette(this.cassettePath, snapshot);
    }
    const live = await this.liveCassette();
    const consumed = [...this.llm.consumed(), ...this.mcp.consumed(), ...(await readConsumed(this.consumedPath))];
    const finished = this.store.finish({ consumed, ...(live !== undefined ? { live } : {}) });
    await this.cleanupTemps();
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

  private async liveCassette(): Promise<Cassette | undefined> {
    if (this.livePath !== undefined) {
      try {
        return await readCassette(this.livePath);
      } catch (error) {
        if (!isEnoent(error)) {
          throw error;
        }
      }
    }
    if (this.liveJournal === undefined) {
      return undefined;
    }
    return this.liveJournal.reload();
  }

  private async cleanupTemps(): Promise<void> {
    const paths = [this.livePath, this.consumedPath].filter((value): value is string => value !== undefined);
    await Promise.all(paths.map((file) => rm(file, { force: true })));
    if (this.livePath !== undefined) {
      await rm(`${this.livePath}.lock`, { force: true });
    }
  }
}

async function readConsumed(file: string | undefined): Promise<number[]> {
  if (file === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((value): value is number => typeof value === "number");
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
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
