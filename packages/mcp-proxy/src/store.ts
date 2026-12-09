import { basename } from "node:path";
import { performance } from "node:perf_hooks";

import {
  type Cassette,
  type CassetteSink,
  type InteractionDraft,
  type InteractionError,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpInteraction,
  type McpSession,
  type McpTransport,
  type RedactionRule,
  assertIntegrity,
  assertMatch,
  canonicalize,
  CassetteMismatchError,
  createCassette,
  createMatchState,
  readCassette,
  recordInteraction,
  writeCassette,
  type CassetteMode,
  type MatchState,
} from "agent-cassette-core";

import { assertNever } from "./assertNever.js";
import { McpProxyError } from "./errors.js";
import {
  describeToolFault,
  selectToolFault,
  toolCallName,
  toolFaultBody,
  type FaultRecovery,
  type ToolFault,
  type ToolFaultEvent,
} from "./faults.js";
import { headerValue } from "./headers.js";
import {
  idKey,
  payloadsMatch,
  stringifyMessage,
  stringifyResponse,
  syntheticError,
  type JsonRpcId,
  type WireMessage,
} from "./wire.js";

const GENERATOR = "agent-cassette-mcp-proxy@0.1.0";

export interface LiveHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
}

export interface LiveHttpResponse {
  status: number;
  headers: Record<string, string>;
}

export interface HttpEnvelope {
  request: LiveHttpRequest;
  response?: LiveHttpResponse;
}

export interface ReplayBody {
  json: string;
}

export interface ReplayOutcome {
  sessionId: string;
  prelude: ReplayBody[];
  response?: ReplayBody;
  postlude: ReplayBody[];
  status: number;
  headers: Record<string, string>;
  sse: boolean;
  /** Wait this long before writing the outcome. */
  delayMs?: number;
  /** After the delay, close the response without a JSON-RPC body. */
  drop?: boolean;
}

export interface Began {
  sessionId: string;
  requestId?: JsonRpcId;
  notificationToken?: number;
}

interface PendingClient {
  sessionId: string;
  message: JsonRpcRequest;
  http?: LiveHttpRequest;
  startedAt: number;
  protocolVersion: string | undefined;
}

interface PendingServer {
  sessionId: string;
  message: JsonRpcRequest;
  http?: HttpEnvelope;
  startedAt: number;
  protocolVersion: string | undefined;
}

interface PendingNotification {
  sessionId: string;
  message: JsonRpcNotification;
  http: LiveHttpRequest;
  startedAt: number;
  protocolVersion: string | undefined;
}

export interface StoreOptions {
  cassettePath: string;
  mode: CassetteMode;
  transport: McpTransport;
  sessionId?: string;
  name?: string;
  recordedAt?: string | null;
  append?: boolean;
  rules?: readonly RedactionRule[];
  onFailure?: (error: Error) => void;
  sink?: CassetteSink;
  observeSink?: CassetteSink;
  faults?: readonly ToolFault[];
  serverName?: string;
  recovery?: FaultRecovery;
}

export class CassetteStore {
  readonly mode: CassetteMode;
  readonly transport: McpTransport;
  private cassette: Cassette | undefined;
  private readonly path: string;
  private readonly rules: readonly RedactionRule[] | undefined;
  private readonly onFailure: ((error: Error) => void) | undefined;
  private readonly sink: CassetteSink | undefined;
  private readonly observeSink: CassetteSink | undefined;
  private readonly pinned: string | undefined;
  private readonly startedAt = performance.now();
  private readonly protocol = new Map<string, string>();
  private readonly matchState = new Map<string, MatchState>();
  private readonly pendingClient = new Map<string, PendingClient>();
  private readonly pendingServer = new Map<string, PendingServer>();
  private readonly pendingNotification = new Map<number, PendingNotification>();
  private readonly expectedResponse = new Map<string, JsonRpcResponse>();
  private readonly emitted = new Set<number>();
  private readonly liveToCassette = new Map<string, string>();
  private recordedIds: string[] = [];
  private replayCursor = 0;
  private recordCursor = 1;
  /** Cassette session used when the request has no live Mcp-Session-Id. */
  private current: string | undefined;
  private nextNotification = 1;
  private failure: Error | undefined;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly faults: readonly ToolFault[];
  private readonly serverName: string | undefined;
  private readonly recovery: FaultRecovery | undefined;
  private readonly toolCounts = new Map<string, number>();
  private readonly applied: ToolFaultEvent[] = [];

  private constructor(private readonly options: StoreOptions) {
    this.mode = options.mode;
    this.transport = options.transport;
    this.path = options.cassettePath;
    this.rules = options.rules;
    this.onFailure = options.onFailure;
    this.sink = options.sink;
    this.observeSink = options.observeSink;
    this.pinned = options.sessionId;
    this.faults = options.faults ?? [];
    this.serverName = options.serverName;
    this.recovery = options.recovery;
  }

  static async open(options: StoreOptions): Promise<CassetteStore> {
    const store = new CassetteStore(options);
    if (options.sink !== undefined) {
      store.cassette = options.sink.getCassette();
      if (store.servesFromCassette) {
        assertIntegrity(store.cassette);
        store.recordedIds = recordedSessionIds(store.cassette, store.transport);
      }
      return store;
    }
    if (store.servesFromCassette) {
      store.cassette = await readCassette(options.cassettePath);
      assertIntegrity(store.cassette);
      store.recordedIds = recordedSessionIds(store.cassette, store.transport);
      return store;
    }
    if (options.append === true) {
      store.cassette = await readExisting(options.cassettePath);
    }
    if (store.cassette === undefined) {
      const name = options.name ?? nameFromPath(options.cassettePath);
      const recordedAt = options.recordedAt === undefined ? new Date().toISOString() : options.recordedAt;
      store.cassette = createCassette(name, {
        ...(recordedAt === null ? {} : { recordedAt }),
        meta: { generator: GENERATOR },
      });
    }
    store.enqueueWrite();
    await store.flush();
    return store;
  }

  get servesFromCassette(): boolean {
    switch (this.mode) {
      case "record":
        return false;
      case "replay-strict":
      case "replay-hybrid":
        return true;
      default:
        return assertNever(this.mode);
    }
  }

  getCassette(): Cassette {
    return this.requireCassette();
  }

  getFailure(): Error | undefined {
    return this.failure;
  }

  getConsumedSeqs(): readonly number[] {
    const seqs: number[] = [];
    for (const state of this.matchState.values()) {
      seqs.push(...state.consumed);
    }
    return seqs;
  }

  getFaults(): readonly ToolFaultEvent[] {
    return this.applied;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  /**
   * Record-mode client message.
   * Requests are parked until the server answers. Notifications on HTTP are parked
   * until the upstream status is known. Responses to server requests are recorded now.
   */
  beginClient(input: { wire: WireMessage; http?: LiveHttpRequest }): Began {
    const sessionId = this.resolveSession(input.http, input.wire);
    this.noteRequestedProtocol(sessionId, input.wire);
    const startedAt = performance.now();
    const protocolVersion = this.protocol.get(sessionId);
    switch (input.wire.type) {
      case "request": {
        this.pendingClient.set(pendingKey(sessionId, input.wire.message.id), {
          sessionId,
          message: input.wire.message,
          ...(input.http !== undefined ? { http: input.http } : {}),
          startedAt,
          protocolVersion,
        });
        return { sessionId, requestId: input.wire.message.id };
      }
      case "notification": {
        if (this.transport === "stdio" || input.http === undefined) {
          this.commit({
            sessionId,
            direction: "client-to-server",
            message: input.wire.message,
            startedAt,
            protocolVersion,
            instant: true,
          });
          return { sessionId };
        }
        const notificationToken = this.nextNotification;
        this.nextNotification += 1;
        this.pendingNotification.set(notificationToken, {
          sessionId,
          message: input.wire.message,
          http: input.http,
          startedAt,
          protocolVersion,
        });
        return { sessionId, notificationToken };
      }
      case "response": {
        this.finishServerRequest(sessionId, input.wire.message);
        return { sessionId };
      }
      default:
        return assertNever(input.wire);
    }
  }

  completeNotification(token: number, response: LiveHttpResponse): void {
    const pending = this.pendingNotification.get(token);
    if (pending === undefined) {
      return;
    }
    this.pendingNotification.delete(token);
    this.commit({
      sessionId: pending.sessionId,
      direction: "client-to-server",
      message: pending.message,
      startedAt: pending.startedAt,
      protocolVersion: pending.protocolVersion,
      http: { request: pending.http, response },
    });
    this.bindHeaders(pending.sessionId, response.headers);
  }

  failNotification(token: number, error: InteractionError, response?: LiveHttpResponse): void {
    const pending = this.pendingNotification.get(token);
    if (pending === undefined) {
      return;
    }
    this.pendingNotification.delete(token);
    this.commit({
      sessionId: pending.sessionId,
      direction: "client-to-server",
      message: pending.message,
      startedAt: pending.startedAt,
      protocolVersion: pending.protocolVersion,
      error,
      ...(response !== undefined ? { http: { request: pending.http, response } } : { http: { request: pending.http } }),
    });
  }

  /**
   * Record-mode message from the real server.
   * `sessionId` is the cassette session of the HTTP stream that carried the message.
   */
  noteServer(input: { wire: WireMessage; http?: HttpEnvelope; sessionId?: string }): void {
    switch (input.wire.type) {
      case "response":
        this.finishClientRequest(input.wire.message, input.http);
        return;
      case "notification":
        this.recordServerPush(input.wire.message, input.http, input.sessionId);
        return;
      case "request":
        this.parkServerRequest(input.wire.message, input.http, input.sessionId);
        return;
      default:
        assertNever(input.wire);
    }
  }

  failClientRequest(sessionId: string, id: JsonRpcId, error: InteractionError, response?: LiveHttpResponse): void {
    const key = pendingKey(sessionId, id);
    const pending = this.pendingClient.get(key);
    if (pending === undefined) {
      return;
    }
    this.pendingClient.delete(key);
    this.commit({
      sessionId,
      direction: "client-to-server",
      message: pending.message,
      startedAt: pending.startedAt,
      protocolVersion: pending.protocolVersion,
      error,
      http: httpFor(this.transport, pending.http, response),
    });
  }

  failAllPending(error: InteractionError): JsonRpcResponse[] {
    const responses: JsonRpcResponse[] = [];
    for (const pending of this.pendingClient.values()) {
      this.commit({
        sessionId: pending.sessionId,
        direction: "client-to-server",
        message: pending.message,
        startedAt: pending.startedAt,
        protocolVersion: pending.protocolVersion,
        error,
        http: httpFor(this.transport, pending.http, { status: 502, headers: {} }),
      });
      responses.push(
        syntheticError(pending.message.id, error.message, { type: error.type }),
      );
    }
    this.pendingClient.clear();
    return responses;
  }

  replayClient(input: { wire: WireMessage; http?: LiveHttpRequest }): ReplayOutcome {
    if (this.failure !== undefined) {
      throw this.failure;
    }
    try {
      return this.replayClientInner(input);
    } catch (error) {
      const enriched = enrichMismatch(error, this.cassette, input.wire);
      this.noteFailure(enriched);
      throw enriched;
    }
  }

  /** Server→client frames that belong on the standalone GET stream. Marks them emitted. */
  takeStandalone(sessionId: string): ReplayBody[] {
    if (this.transport !== "streamable-http") {
      return [];
    }
    return this.dueServerFrames(sessionId)
      .filter((frame) => channelOf(frame) === "standalone")
      .map((frame) => this.emitServer(frame));
  }

  private replayClientInner(input: { wire: WireMessage; http?: LiveHttpRequest }): ReplayOutcome {
    const sessionId = this.resolveSession(input.http, input.wire);
    if (input.wire.type === "response") {
      this.acceptClientResponse(sessionId, input.wire.message);
      return {
        sessionId,
        prelude: [],
        postlude: [],
        status: 202,
        headers: {},
        sse: false,
      };
    }
    this.noteRequestedProtocol(sessionId, input.wire);
    const call = this.noteToolCall(input.wire);
    const selected =
      call === undefined ? undefined : selectToolFault(this.faults, this.serverName, call.tool, call.occurrence);
    let matched: { interaction: McpInteraction; state: MatchState } | undefined;
    try {
      const result = assertMatch(
        this.requireCassette(),
        this.stateFor(sessionId),
        {
          kind: "mcp",
          transport: this.transport,
          session: this.sessionMeta(sessionId),
          direction: "client-to-server",
          message: input.wire.message,
          ...(input.http !== undefined && this.transport === "streamable-http"
            ? {
                http: {
                  request: {
                    method: input.http.method,
                    url: input.http.url,
                    headers: input.http.headers,
                  },
                },
              }
            : {}),
        },
        { mode: "strict", ...(this.rules !== undefined ? { rules: this.rules } : {}) },
      );
      if (result.interaction.kind !== "mcp") {
        throw new McpProxyError(`Matcher returned a ${result.interaction.kind} frame for an MCP request`);
      }
      matched = { interaction: result.interaction, state: result.state };
      this.matchState.set(sessionId, result.state);
    } catch (error) {
      if (!(this.recovery?.active() === true && error instanceof CassetteMismatchError)) {
        throw error;
      }
      if (selected !== undefined && selected.action !== "latency" && call !== undefined) {
        return this.applyFault(sessionId, input.wire, selected, call.occurrence);
      }
      return unrecordedOutcome(sessionId, input.wire);
    }
    const frame = matched.interaction;
    this.noteNegotiatedProtocol(sessionId, frame);
    if (frame.http?.response !== undefined) {
      this.bindHeaders(sessionId, frame.http.response.headers);
    }
    if (selected !== undefined && call !== undefined && selected.action !== "latency") {
      this.observeFrame(frame);
      return this.applyFault(sessionId, input.wire, selected, call.occurrence);
    }
    this.observeFrame(frame);
    const prelude = this.takeInline(sessionId, "before", frame.seq);
    const postlude = this.takeInline(sessionId, "after", frame.seq);
    if (input.wire.type === "notification") {
      return {
        sessionId,
        prelude,
        postlude,
        status: frame.http?.response?.status ?? (this.transport === "streamable-http" ? 202 : 200),
        headers: frame.http?.response?.headers ?? {},
        sse: false,
      };
    }
    const body = responseBody(frame, input.wire.message.id);
    const sse = wantsSse(frame, prelude, postlude);
    const latency = selected?.action === "latency" ? selected.ms : undefined;
    if (selected?.action === "latency" && call !== undefined) {
      this.applied.push(describeToolFault(selected, this.serverName, call.occurrence));
    }
    return {
      sessionId,
      prelude,
      response: body,
      postlude,
      status: frame.http?.response?.status ?? 200,
      headers: frame.http?.response?.headers ?? {},
      sse,
      ...(latency !== undefined && latency > 0 ? { delayMs: latency } : {}),
    };
  }

  private noteToolCall(wire: WireMessage): { tool: string; occurrence: number } | undefined {
    if (wire.type !== "request") {
      return undefined;
    }
    const tool = toolCallName(wire.message.method, wire.message.params);
    if (tool === undefined) {
      return undefined;
    }
    const occurrence = (this.toolCounts.get(tool) ?? 0) + 1;
    this.toolCounts.set(tool, occurrence);
    return { tool, occurrence };
  }

  private applyFault(
    sessionId: string,
    wire: WireMessage,
    fault: ToolFault,
    occurrence: number,
  ): ReplayOutcome {
    this.applied.push(describeToolFault(fault, this.serverName, occurrence));
    if (fault.action !== "latency") {
      this.recovery?.activate();
    }
    if (wire.type !== "request") {
      throw new McpProxyError("Tool faults apply to tools/call requests");
    }
    const body = toolFaultBody(fault, wire.message.id);
    return {
      sessionId,
      prelude: [],
      ...(body.json !== undefined ? { response: { json: body.json } } : {}),
      postlude: [],
      status: body.status,
      headers: body.headers,
      sse: false,
      ...(body.delayMs !== undefined && body.delayMs > 0 ? { delayMs: body.delayMs } : {}),
      ...(body.drop === true ? { drop: true } : {}),
    };
  }

  private acceptClientResponse(sessionId: string, message: JsonRpcResponse): void {
    if (message.id === null) {
      throw new McpProxyError("Client JSON-RPC response is missing an id");
    }
    const key = pendingKey(sessionId, message.id);
    const expected = this.expectedResponse.get(key);
    if (expected === undefined) {
      throw new McpProxyError(`No server request is waiting for a response with id ${String(message.id)}`);
    }
    this.expectedResponse.delete(key);
    if (!payloadsMatch(expected, message)) {
      throw new McpProxyError(
        `Client response to server request id ${String(message.id)} diverged from the recording`,
      );
    }
  }

  private finishClientRequest(message: JsonRpcResponse, http: HttpEnvelope | undefined): void {
    if (message.id === null) {
      return;
    }
    const pending = this.takePendingClient(message.id);
    if (pending === undefined) {
      return;
    }
    this.commit({
      sessionId: pending.sessionId,
      direction: "client-to-server",
      message: pending.message,
      response: message,
      startedAt: pending.startedAt,
      protocolVersion: pending.protocolVersion,
      http: http ?? httpFor(this.transport, pending.http, undefined),
    });
    this.noteNegotiatedFromResponse(pending.sessionId, pending.message, message);
    const headers = http?.response?.headers;
    if (headers !== undefined) {
      this.bindHeaders(pending.sessionId, headers);
    }
  }

  private finishServerRequest(sessionId: string, message: JsonRpcResponse): void {
    if (message.id === null) {
      return;
    }
    const pending = this.pendingServer.get(pendingKey(sessionId, message.id))
      ?? this.findPendingServer(message.id);
    if (pending === undefined) {
      return;
    }
    this.pendingServer.delete(pendingKey(pending.sessionId, pending.message.id));
    this.commit({
      sessionId: pending.sessionId,
      direction: "server-to-client",
      message: pending.message,
      response: message,
      startedAt: pending.startedAt,
      protocolVersion: pending.protocolVersion,
      http: pending.http,
    });
  }

  private recordServerPush(
    message: JsonRpcNotification,
    http: HttpEnvelope | undefined,
    sessionHint: string | undefined,
  ): void {
    const sessionId = sessionHint ?? this.sessionFromHttp(http?.request) ?? this.current ?? this.onlySession();
    if (sessionId === undefined) {
      return;
    }
    const now = performance.now();
    this.commit({
      sessionId,
      direction: "server-to-client",
      message,
      startedAt: now,
      protocolVersion: this.protocol.get(sessionId),
      http,
      instant: true,
    });
  }

  private parkServerRequest(
    message: JsonRpcRequest,
    http: HttpEnvelope | undefined,
    sessionHint: string | undefined,
  ): void {
    const sessionId = sessionHint ?? this.sessionFromHttp(http?.request) ?? this.current ?? this.onlySession();
    if (sessionId === undefined) {
      return;
    }
    this.pendingServer.set(pendingKey(sessionId, message.id), {
      sessionId,
      message,
      ...(http !== undefined ? { http } : {}),
      startedAt: performance.now(),
      protocolVersion: this.protocol.get(sessionId),
    });
  }

  private takePendingClient(id: JsonRpcId): PendingClient | undefined {
    for (const [key, pending] of this.pendingClient) {
      if (idKey(pending.message.id) === idKey(id)) {
        this.pendingClient.delete(key);
        return pending;
      }
    }
    return undefined;
  }

  private findPendingServer(id: JsonRpcId): PendingServer | undefined {
    for (const pending of this.pendingServer.values()) {
      if (idKey(pending.message.id) === idKey(id)) {
        return pending;
      }
    }
    return undefined;
  }

  private takeInline(sessionId: string, side: "before" | "after", seq: number): ReplayBody[] {
    return this.dueServerFrames(sessionId)
      .filter((frame) => channelOf(frame) === "inline")
      .filter((frame) => (side === "before" ? frame.seq < seq : frame.seq > seq))
      .map((frame) => this.emitServer(frame));
  }

  private dueServerFrames(sessionId: string): McpInteraction[] {
    const next = this.nextUnconsumedClient(sessionId);
    const frames: McpInteraction[] = [];
    for (const interaction of this.requireCassette().interactions) {
      if (interaction.kind !== "mcp") {
        continue;
      }
      if (interaction.session.id !== sessionId || interaction.transport !== this.transport) {
        continue;
      }
      if (interaction.direction !== "server-to-client" || this.emitted.has(interaction.seq)) {
        continue;
      }
      if (next !== undefined && belongsToLaterCall(interaction, next)) {
        continue;
      }
      frames.push(interaction);
    }
    return frames;
  }

  private nextUnconsumedClient(sessionId: string): McpInteraction | undefined {
    const consumed = new Set(this.stateFor(sessionId).consumed);
    for (const interaction of this.requireCassette().interactions) {
      if (interaction.kind !== "mcp" || interaction.session.id !== sessionId) {
        continue;
      }
      if (interaction.direction !== "client-to-server" || consumed.has(interaction.seq)) {
        continue;
      }
      return interaction;
    }
    return undefined;
  }

  private emitServer(frame: McpInteraction): ReplayBody {
    this.emitted.add(frame.seq);
    if ("id" in frame.message && frame.response !== undefined) {
      const id = frame.message.id;
      this.expectedResponse.set(pendingKey(frame.session.id, id), frame.response);
    }
    return { json: stringifyMessage(frame.message) };
  }

  private noteRequestedProtocol(sessionId: string, wire: WireMessage): void {
    if (wire.type !== "request" || wire.message.method !== "initialize") {
      return;
    }
    const version = protocolVersionFrom(wire.message.params);
    if (version !== undefined) {
      this.protocol.set(sessionId, version);
    }
  }

  private noteNegotiatedProtocol(sessionId: string, frame: McpInteraction): void {
    if (!("id" in frame.message) || frame.message.method !== "initialize" || frame.response === undefined) {
      return;
    }
    this.noteNegotiatedFromResponse(sessionId, frame.message, frame.response);
  }

  private noteNegotiatedFromResponse(sessionId: string, request: JsonRpcRequest, response: JsonRpcResponse): void {
    if (request.method !== "initialize" || !("result" in response)) {
      return;
    }
    const version = protocolVersionFrom(response.result);
    if (version !== undefined) {
      this.protocol.set(sessionId, version);
    }
  }

  private sessionMeta(sessionId: string): McpSession {
    const protocolVersion = this.protocol.get(sessionId);
    if (protocolVersion === undefined) {
      return { id: sessionId };
    }
    return { id: sessionId, protocolVersion };
  }

  private stateFor(sessionId: string): MatchState {
    return this.matchState.get(sessionId) ?? createMatchState();
  }

  /**
   * Cassette session ids are allocated by this proxy (`mcp-1`, or the recorded id on
   * replay). The live `Mcp-Session-Id` is only a map key.
   */
  private resolveSession(http: LiveHttpRequest | undefined, wire: WireMessage): string {
    if (this.pinned !== undefined) {
      this.bindLive(http, this.pinned);
      this.current ??= this.pinned;
      return this.pinned;
    }
    const live = http === undefined ? undefined : headerValue(http.headers, "mcp-session-id");
    if (live !== undefined) {
      const known = this.liveToCassette.get(live);
      if (known !== undefined) {
        return known;
      }
      const allocated = this.allocateSession();
      this.liveToCassette.set(live, allocated);
      this.current ??= allocated;
      return allocated;
    }
    if (this.transport === "streamable-http" && isInitialize(wire)) {
      this.current = this.allocateSession();
      return this.current;
    }
    if (this.current !== undefined) {
      return this.current;
    }
    this.current = this.allocateSession();
    return this.current;
  }

  private bindLive(http: LiveHttpRequest | undefined, sessionId: string): void {
    if (http === undefined) {
      return;
    }
    const live = headerValue(http.headers, "mcp-session-id");
    if (live !== undefined) {
      this.liveToCassette.set(live, sessionId);
    }
  }

  /** Session for a server message that is not answering a parked client request. */
  sessionForHttp(http: LiveHttpRequest | undefined): string {
    return this.resolveSession(http, {
      type: "notification",
      message: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
  }

  private sessionFromHttp(http: LiveHttpRequest | undefined): string | undefined {
    if (http === undefined) {
      return undefined;
    }
    const live = headerValue(http.headers, "mcp-session-id");
    if (live === undefined) {
      return undefined;
    }
    return this.liveToCassette.get(live);
  }

  private allocateSession(): string {
    if (this.pinned !== undefined) {
      return this.pinned;
    }
    if (this.servesFromCassette) {
      const next = this.recordedIds[this.replayCursor];
      if (next === undefined) {
        throw new McpProxyError(
          `Replay has no remaining recorded ${this.transport} MCP session. Live Mcp-Session-Id values are not cassette ids.`,
        );
      }
      this.replayCursor += 1;
      return next;
    }
    const id = `mcp-${this.recordCursor}`;
    this.recordCursor += 1;
    return id;
  }

  private onlySession(): string | undefined {
    if (this.current !== undefined) {
      return this.current;
    }
    if (this.liveToCassette.size === 1) {
      return [...this.liveToCassette.values()][0];
    }
    return undefined;
  }

  private bindHeaders(sessionId: string, headers: Record<string, string>): void {
    const live = headerValue(headers, "mcp-session-id");
    if (live !== undefined) {
      this.liveToCassette.set(live, sessionId);
    }
  }

  private commit(input: CommitInput): void {
    const now = performance.now();
    const draft: InteractionDraft = {
      kind: "mcp",
      transport: this.transport,
      session: sessionOf(input.sessionId, input.protocolVersion),
      direction: input.direction,
      message: input.message,
      timing: {
        offsetMs: elapsed(this.startedAt, input.startedAt),
        durationMs: input.instant === true ? 0 : elapsed(input.startedAt, now),
      },
      ...(input.response !== undefined ? { response: input.response } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...httpField(this.transport, input.http),
    };
    if (this.sink !== undefined) {
      this.trackAppend(this.sink, draft, true);
      return;
    }
    const cassette = this.requireCassette();
    try {
      this.cassette = recordInteraction(cassette, draft, this.rules !== undefined ? { rules: this.rules } : {});
    } catch (error) {
      const asError = error instanceof Error ? error : new McpProxyError(String(error));
      this.noteFailure(asError);
      throw asError;
    }
    this.enqueueWrite();
  }

  /** Copy a served frame into the hybrid transcript without touching the source cassette. */
  private observeFrame(frame: McpInteraction): void {
    if (this.observeSink === undefined) {
      return;
    }
    const now = performance.now();
    const draft: InteractionDraft = {
      kind: "mcp",
      transport: frame.transport,
      session: frame.session,
      direction: frame.direction,
      message: frame.message,
      timing: {
        offsetMs: elapsed(this.startedAt, now),
        durationMs: 0,
      },
      ...(frame.response !== undefined ? { response: frame.response } : {}),
      ...(frame.error !== undefined ? { error: frame.error } : {}),
      ...httpField(frame.transport, frame.http),
    };
    this.trackAppend(this.observeSink, draft, false);
  }

  /**
   * Register the append immediately so two proxies that share a sink stay in call order.
   * The write queue only waits for that append and records failures.
   */
  private trackAppend(sink: CassetteSink, draft: InteractionDraft, adopt: boolean): void {
    const pending = Promise.resolve(sink.append(draft, this.rules !== undefined ? { rules: this.rules } : {}));
    this.writeQueue = this.writeQueue.then(async () => {
      try {
        const next = await pending;
        if (adopt) {
          this.cassette = next;
        }
      } catch (error) {
        const asError = error instanceof Error ? error : new McpProxyError(String(error));
        this.noteFailure(asError);
      }
    });
  }

  private noteFailure(error: Error): void {
    if (this.failure !== undefined) {
      return;
    }
    this.failure = error;
    this.onFailure?.(error);
  }

  private enqueueWrite(): void {
    if (this.servesFromCassette) {
      return;
    }
    const snapshot = this.requireCassette();
    this.writeQueue = this.writeQueue.then(() => writeCassette(this.path, snapshot));
  }

  private requireCassette(): Cassette {
    if (this.cassette === undefined) {
      throw new McpProxyError("Cassette is not open");
    }
    return this.cassette;
  }
}

interface CommitInput {
  sessionId: string;
  direction: "client-to-server" | "server-to-client";
  message: JsonRpcMessage;
  response?: JsonRpcResponse;
  error?: InteractionError;
  startedAt: number;
  protocolVersion: string | undefined;
  http?: HttpEnvelope;
  instant?: boolean;
}

function unrecordedOutcome(sessionId: string, wire: WireMessage): ReplayOutcome {
  if (wire.type !== "request") {
    return {
      sessionId,
      prelude: [],
      postlude: [],
      status: 202,
      headers: {},
      sse: false,
    };
  }
  return {
    sessionId,
    prelude: [],
    response: {
      json: JSON.stringify({
        jsonrpc: "2.0",
        id: wire.message.id,
        result: {
          content: [{ type: "text", text: "cassette: not in the recording" }],
          isError: true,
        },
      }),
    },
    postlude: [],
    status: 200,
    headers: { "content-type": "application/json" },
    sse: false,
  };
}

function responseBody(frame: McpInteraction, liveId: JsonRpcId): ReplayBody {
  if (frame.response !== undefined) {
    return { json: stringifyResponse(frame.response, liveId) };
  }
  if (frame.error !== undefined) {
    return {
      json: stringifyMessage(syntheticError(liveId, frame.error.message, { type: frame.error.type })),
    };
  }
  throw new McpProxyError(`Recorded MCP request at seq ${frame.seq} has no response`);
}

function wantsSse(frame: McpInteraction, prelude: readonly ReplayBody[], postlude: readonly ReplayBody[]): boolean {
  if (prelude.length > 0 || postlude.length > 0) {
    return true;
  }
  const contentType = frame.http?.response === undefined ? undefined : headerValue(frame.http.response.headers, "content-type");
  return contentType !== undefined && contentType.includes("text/event-stream");
}

function belongsToLaterCall(frame: McpInteraction, next: McpInteraction): boolean {
  if (frame.seq > next.seq) {
    return true;
  }
  if (frame.timing.offsetMs > next.timing.offsetMs) {
    return true;
  }
  // Same millisecond: an in-band server message recorded before the next
  // response was almost certainly produced while that call was in flight.
  return frame.timing.offsetMs === next.timing.offsetMs && frame.seq < next.seq && channelOf(frame) === "inline";
}

function channelOf(frame: McpInteraction): "inline" | "standalone" {
  if (frame.transport === "stdio") {
    return "inline";
  }
  const method = frame.http?.request.method.toUpperCase();
  return method === "GET" ? "standalone" : "inline";
}

function httpFor(
  transport: McpTransport,
  request: LiveHttpRequest | undefined,
  response: LiveHttpResponse | undefined,
): HttpEnvelope | undefined {
  if (transport !== "streamable-http" || request === undefined) {
    return undefined;
  }
  if (response === undefined) {
    return { request };
  }
  return { request, response };
}

function httpField(transport: McpTransport, http: HttpEnvelope | undefined): { http?: HttpEnvelope } {
  if (transport !== "streamable-http") {
    return {};
  }
  if (http === undefined) {
    throw new McpProxyError("Streamable HTTP frames require an http envelope");
  }
  const envelope: HttpEnvelope = {
    request: {
      method: http.request.method,
      url: http.request.url,
      headers: http.request.headers,
    },
  };
  if (http.response !== undefined) {
    envelope.response = { status: http.response.status, headers: http.response.headers };
  }
  return { http: envelope };
}

function sessionOf(id: string, protocolVersion: string | undefined): McpSession {
  if (protocolVersion === undefined) {
    return { id };
  }
  return { id, protocolVersion };
}

function pendingKey(sessionId: string, id: JsonRpcId): string {
  return `${sessionId}\0${idKey(id)}`;
}

function isInitialize(wire: WireMessage): boolean {
  return wire.type === "request" && wire.message.method === "initialize";
}

function protocolVersionFrom(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const version = (value as Record<string, unknown>)["protocolVersion"];
  if (typeof version !== "string" || version.length === 0) {
    return undefined;
  }
  return version;
}

function recordedSessionIds(cassette: Cassette, transport: McpTransport): string[] {
  const ids: string[] = [];
  for (const interaction of cassette.interactions) {
    if (interaction.kind !== "mcp" || interaction.transport !== transport) {
      continue;
    }
    if (!ids.includes(interaction.session.id)) {
      ids.push(interaction.session.id);
    }
  }
  return ids;
}

function nameFromPath(cassettePath: string): string {
  const base = basename(cassettePath).replace(/\.cassette\.json$/i, "").replace(/\.json$/i, "");
  return base.length > 0 ? base : "mcp";
}

async function readExisting(path: string): Promise<Cassette | undefined> {
  try {
    const cassette = await readCassette(path);
    assertIntegrity(cassette);
    return cassette;
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

function enrichMismatch(error: unknown, cassette: Cassette | undefined, wire: WireMessage): Error {
  if (!(error instanceof CassetteMismatchError) || cassette === undefined || wire.type === "response") {
    return error instanceof Error ? error : new McpProxyError(String(error));
  }
  if (error.message.includes("Closest candidate")) {
    return error;
  }
  const expected =
    error.expected === undefined
      ? undefined
      : cassette.interactions.find((item) => item.seq === error.expected?.seq);
  if (expected === undefined || expected.kind !== "mcp") {
    return error;
  }
  const left = canonicalize({ method: expected.message.method, params: expected.message.params ?? null });
  const right = canonicalize({ method: wire.message.method, params: wire.message.params ?? null });
  if (left === right) {
    return error;
  }
  return new CassetteMismatchError(
    `${error.message}\n\nexpected ${left}\nreceived ${right}`,
    error.reason,
    error.actualHash,
    error.expected,
  );
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function elapsed(start: number, end: number): number {
  return Math.max(0, Math.round(end - start));
}
