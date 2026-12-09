import type { Readable, Writable } from "node:stream";

import type { Cassette, CassetteMode, CassetteSink, McpTransport, RedactionRule } from "agent-cassette-core";

import type { FaultRecovery, ToolFault, ToolFaultEvent } from "./faults.js";

/** Path the streamable HTTP proxy serves when `path` is omitted. */
export const MCP_PROXY_PATH = "/mcp";

export interface McpProxyListen {
  /** Defaults to 127.0.0.1. */
  host?: string;
  /** Defaults to 0 (ephemeral). */
  port?: number;
}

export interface McpProxyOptions {
  /** Filesystem path of the `.cassette.json` file. */
  cassettePath: string;
  /**
   * `record` forwards to a real MCP server and appends frames.
   * `replay-strict` and `replay-hybrid` both serve MCP only from the cassette
   * and do not spawn or contact the server. Hybrid locks MCP responses so an
   * LLM proxy can stay live; this package does not open an upstream in either
   * replay mode.
   */
  mode: CassetteMode;
  transport: McpTransport;
  /**
   * STDIO server command. Required for `record`. Ignored for replay so a
   * replay never starts the server process.
   */
  command?: string;
  args?: readonly string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  /**
   * Client-to-proxy byte stream for STDIO. Defaults to `process.stdin`, which
   * is what the CLI should use when this process is the server the agent spawns.
   */
  input?: Readable;
  /** Proxy-to-client byte stream for STDIO. Defaults to `process.stdout`. */
  output?: Writable;
  /** Listen address for streamable HTTP. */
  listen?: McpProxyListen;
  /**
   * Upstream MCP endpoint, for example `http://127.0.0.1:3000/mcp`.
   * A streamable HTTP record request fails without it. The proxy can listen
   * before the upstream is known. Ignored for replay.
   */
  upstream?: string;
  /** HTTP path to serve. Defaults to `/mcp`. */
  path?: string;
  /**
   * Cassette session id to use for every live connection.
   * When omitted, record allocates `mcp-1`, `mcp-2`, … and replay uses the
   * recorded session ids in first-seen order. Never the live `Mcp-Session-Id`.
   */
  sessionId?: string;
  /** Cassette `name`. Defaults to the file name without `.cassette.json`. */
  name?: string;
  /**
   * Timestamp stored on a new cassette. Omit to use the record start time.
   * Pass `null` to leave `recordedAt` out of the file.
   */
  recordedAt?: string | null;
  /** Append to an existing cassette instead of replacing it. */
  append?: boolean;
  /** Redaction rules. Record and replay must use the same list. */
  rules?: readonly RedactionRule[];
  /**
   * Shared cassette. When set, this proxy does not read or write `cassettePath`.
   * Record appends here. Replay matches against `getCassette()` at startup.
   */
  sink?: CassetteSink;
  /**
   * Replay-only journal for the calls that were actually served.
   * Hybrid replay uses this so a live LLM transcript can be compared with the recording.
   * It is not the cassette clients are matched against.
   */
  observeSink?: CassetteSink;
  /** Fired once, the first time record or replay fails. */
  onFailure?: (error: Error) => void;
  /**
   * Abort a record-mode upstream HTTP request that produces no response.
   * STDIO has no request timer; a dead server is recorded when the process exits.
   */
  requestTimeoutMs?: number;
  /**
   * Replay-only tool faults. Record mode ignores them. A mutating fault lets
   * later mismatches continue so the agent can take a recovery path.
   */
  faults?: readonly ToolFault[];
  /**
   * Name of this proxy's server, used to scope `server:<name>` faults.
   * When `sessionId` is also set to this name, the cassette session id matches.
   */
  serverName?: string;
  /** Shared latch. The first mutating fault (MCP or LLM) opens the recovery path. */
  recovery?: FaultRecovery;
  /**
   * Headers added to record-mode upstream requests. Client headers win on conflict.
   * Replay ignores them. Used so an mcp.json `headers` map reaches the real server
   * while the rewritten client config only contains the proxy URL.
   */
  upstreamHeaders?: Record<string, string>;
}

export interface McpProxyHandle {
  readonly mode: CassetteMode;
  readonly transport: McpTransport;
  readonly cassettePath: string;
  /** Bound address. Present for streamable HTTP. */
  readonly address?: { host: string; port: number };
  /** URL the MCP client should use. Present for streamable HTTP. */
  readonly url?: string;
  /** In-memory cassette. On replay this is the file that was loaded. */
  getCassette(): Cassette;
  /** First record/replay failure, if one has happened. */
  getFailure(): Error | undefined;
  /** Seqs consumed by strict replay. Empty while recording. */
  getConsumedSeqs(): readonly number[];
  /** Faults this proxy applied during replay. Empty while recording. */
  getFaults(): readonly ToolFaultEvent[];
  /** Stop listening, stop the server process, and flush a recording. Idempotent. */
  stop(): Promise<void>;
}
