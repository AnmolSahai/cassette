import {
  canonicalize,
  CassetteMatcher,
  CassetteMismatchError,
  createCassette,
  recordInteraction,
  summarizeInteraction,
  type Cassette,
  type CassetteMode,
  type HttpRequest,
  type HttpResponse,
  type Interaction,
  type InteractionDraft,
  type JsonRpcMessage,
  type JsonRpcResponse,
  type MatchRequest,
  type McpDraft,
  type McpSession,
  type McpTransport,
  type Provider,
  type RedactionRule,
} from "cassette-core";

import type { HttpResult } from "./http.js";
import { diffTrajectories, focusOf, trajectoryOf } from "./trajectory.js";
import { assertNever, errorMessage, isPlainObject } from "./util.js";

export interface Divergence {
  message: string;
}

export interface StoreOptions {
  mode: CassetteMode;
  cassette: Cassette;
  rules?: readonly RedactionRule[];
  openaiUpstream: string;
  anthropicUpstream: string;
  mcpUpstream?: string;
  mcpTransport: McpTransport;
  mcpSessionId: string;
  onDivergence?: () => void;
}

export interface McpCall {
  message: JsonRpcMessage;
  envelope?: { method: string; url: string; headers: Record<string, string> };
  forward?: () => Promise<McpUpstream>;
}

export interface McpUpstream {
  response?: JsonRpcResponse;
  status: number;
  headers: Record<string, string>;
  error?: string;
}

const GENERATOR = "cassette-cli@0.0.0";

export class CassetteStore {
  readonly mode: CassetteMode;
  readonly openaiUpstream: string;
  readonly anthropicUpstream: string;
  readonly mcpUpstream: string | undefined;
  readonly mcpTransport: McpTransport;
  readonly mcpSessionId: string;
  private cassette: Cassette;
  private readonly rules: readonly RedactionRule[] | undefined;
  private readonly matcher: CassetteMatcher | undefined;
  private live: Cassette | undefined;
  private divergence: Divergence | undefined;
  private protocolVersion: string | undefined;
  private readonly startedAt = Date.now();
  private tail: Promise<void> = Promise.resolve();
  private onDivergence: (() => void) | undefined;

  constructor(options: StoreOptions) {
    this.mode = options.mode;
    this.cassette = options.cassette;
    this.rules = options.rules;
    this.openaiUpstream = options.openaiUpstream;
    this.anthropicUpstream = options.anthropicUpstream;
    this.mcpUpstream = options.mcpUpstream;
    this.mcpTransport = options.mcpTransport;
    this.mcpSessionId = options.mcpSessionId;
    this.onDivergence = options.onDivergence;
    this.matcher =
      options.mode === "record" ? undefined : new CassetteMatcher(options.cassette, { rules: options.rules });
    this.live =
      options.mode === "replay-hybrid" ? createCassette(`${options.cassette.name}-live`) : undefined;
  }

  setOnDivergence(callback: () => void): void {
    this.onDivergence = callback;
  }

  snapshot(): Cassette {
    return this.cassette;
  }

  origin(provider: Provider): string {
    switch (provider) {
      case "openai":
      case "generic":
        return this.openaiUpstream;
      case "anthropic":
        return this.anthropicUpstream;
      default:
        return assertNever(provider);
    }
  }

  handleLlm(provider: Provider, request: HttpRequest, forward: () => Promise<HttpResult>): Promise<HttpResult> {
    return this.exclusive(() => this.handleLlmLocked(provider, request, forward));
  }

  handleMcp(call: McpCall): Promise<HttpResult> {
    return this.exclusive(() => this.handleMcpLocked(call));
  }

  finish(): { divergence?: Divergence; hybridText?: string; hybridSame?: boolean } {
    const divergence = this.divergence ?? this.unconsumedDivergence();
    if (divergence !== undefined) {
      return { divergence };
    }
    if (this.mode !== "replay-hybrid" || this.live === undefined) {
      return {};
    }
    const diff = diffTrajectories(trajectoryOf(this.cassette), trajectoryOf(this.live));
    const verdict = hybridVerdict(diff.sameTools, diff.sameFinalState);
    return {
      hybridSame: diff.same,
      hybridText: `HYBRID REPLAY\n${diff.text}\n\n${verdict}`,
    };
  }

  private async handleLlmLocked(
    provider: Provider,
    request: HttpRequest,
    forward: () => Promise<HttpResult>,
  ): Promise<HttpResult> {
    const started = Date.now();
    if (this.serves("llm")) {
      const matched = this.match({ kind: "llm", provider, request });
      if (matched.divergence !== undefined) {
        return divergedHttp(matched.divergence);
      }
      return fromRecordedHttp(matched.interaction);
    }
    let upstream: HttpResult;
    try {
      upstream = await forward();
    } catch (error) {
      const message = `Upstream LLM request failed: ${errorMessage(error)}`;
      this.commit({
        kind: "llm",
        provider,
        request,
        error: { type: "transport", message },
        timing: this.timing(started),
      });
      return {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { error: { message } },
      };
    }
    const response = toHttpResponse(upstream);
    this.commit({
      kind: "llm",
      provider,
      request,
      response,
      timing: this.timing(started),
    });
    return upstream;
  }

  private async handleMcpLocked(call: McpCall): Promise<HttpResult> {
    const started = Date.now();
    const session = this.sessionFor(call.message);
    const request: MatchRequest = {
      kind: "mcp",
      transport: this.mcpTransport,
      session,
      direction: "client-to-server",
      message: call.message,
    };
    if (this.serves("mcp")) {
      const matched = this.match(request);
      if (matched.divergence !== undefined) {
        return divergedHttp(matched.divergence);
      }
      this.commitObserved(matched.interaction, started);
      return fromRecordedMcp(matched.interaction, call.message);
    }
    if (call.forward === undefined) {
      const message = "MCP record mode needs an upstream. Set --mcp-upstream or CASSETTE_MCP_UPSTREAM.";
      return {
        status: 500,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { error: { message } },
      };
    }
    let upstream: McpUpstream;
    try {
      upstream = await call.forward();
    } catch (error) {
      const message = `Upstream MCP request failed: ${errorMessage(error)}`;
      this.commit(mcpDraft(session, call, this.timing(started), { error: { type: "transport", message } }));
      return {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { error: { message } },
      };
    }
    if (upstream.error !== undefined) {
      this.commit(
        mcpDraft(session, call, this.timing(started), {
          error: { type: "protocol", message: upstream.error },
          status: upstream.status,
          headers: upstream.headers,
        }),
      );
      return {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { error: { message: upstream.error } },
      };
    }
    this.commit(
      mcpDraft(session, call, this.timing(started), {
        response: upstream.response,
        status: upstream.status,
        headers: upstream.headers,
      }),
    );
    if (!isRequest(call.message)) {
      return { status: 202, headers: {}, body: undefined };
    }
    return {
      status: upstream.status,
      headers: { "content-type": "application/json; charset=utf-8", ...upstream.headers },
      body: upstream.response ?? {},
    };
  }

  private serves(kind: "llm" | "mcp"): boolean {
    if (this.mode === "replay-strict") {
      return true;
    }
    return this.mode === "replay-hybrid" && kind === "mcp";
  }

  private match(request: MatchRequest): { interaction: Interaction; divergence?: undefined } | { interaction?: undefined; divergence: Divergence } {
    if (this.matcher === undefined) {
      return { divergence: this.noteDivergence("Replay matcher is not available in record mode.") };
    }
    try {
      const interaction = this.matcher.assert(request);
      return { interaction };
    } catch (error) {
      if (!(error instanceof CassetteMismatchError)) {
        throw error;
      }
      const expected =
        error.expected === undefined
          ? undefined
          : this.cassette.interactions.find((item) => item.seq === error.expected?.seq);
      const detail = expected === undefined ? "" : focusDiff(expected, request);
      const message = detail.length > 0 ? `${error.message}\n\n${detail}` : error.message;
      return { divergence: this.noteDivergence(message) };
    }
  }

  private noteDivergence(message: string): Divergence {
    if (this.divergence === undefined) {
      this.divergence = { message };
      const notify = this.onDivergence;
      if (notify !== undefined) {
        setImmediate(notify);
      }
    }
    return this.divergence;
  }

  private commit(draft: InteractionDraft): void {
    if (this.mode === "record") {
      this.cassette = recordInteraction(this.cassette, draft, { rules: this.rules });
      return;
    }
    if (this.live !== undefined) {
      this.live = recordInteraction(this.live, draft, { rules: this.rules });
    }
  }

  private commitObserved(interaction: Interaction, started: number): void {
    if (this.live === undefined || interaction.kind !== "mcp") {
      return;
    }
    this.live = recordInteraction(
      this.live,
      {
        kind: "mcp",
        transport: interaction.transport,
        session: interaction.session,
        direction: interaction.direction,
        message: interaction.message,
        ...(interaction.response !== undefined ? { response: interaction.response } : {}),
        ...(interaction.http !== undefined ? { http: interaction.http } : {}),
        timing: this.timing(started),
      },
      { rules: this.rules },
    );
  }

  private sessionFor(message: JsonRpcMessage): McpSession {
    if (message.method === "initialize" && isPlainObject(message.params)) {
      const version = message.params["protocolVersion"];
      if (typeof version === "string" && version.length > 0) {
        this.protocolVersion = version;
      }
    }
    if (this.protocolVersion === undefined) {
      return { id: this.mcpSessionId };
    }
    return { id: this.mcpSessionId, protocolVersion: this.protocolVersion };
  }

  private timing(started: number): { offsetMs: number; durationMs: number } {
    return {
      offsetMs: Math.max(0, started - this.startedAt),
      durationMs: Math.max(0, Date.now() - started),
    };
  }

  private unconsumedDivergence(): Divergence | undefined {
    if (this.matcher === undefined) {
      return undefined;
    }
    const consumed = new Set(this.matcher.getState().consumed);
    const missing = this.cassette.interactions.filter((interaction) => {
      if (consumed.has(interaction.seq)) {
        return false;
      }
      if (interaction.kind === "mcp" && interaction.direction === "server-to-client") {
        return false;
      }
      if (this.mode === "replay-hybrid" && interaction.kind === "llm") {
        return false;
      }
      return true;
    });
    if (missing.length === 0) {
      return undefined;
    }
    const lines = missing.map((interaction) => `  seq ${interaction.seq}  ${summarizeInteraction(interaction)}`);
    return this.noteDivergence(`Replay ended early. These recorded calls were not made:\n${lines.join("\n")}`);
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export function cassetteForRecord(input: {
  name: string;
  description?: string;
  openaiUpstream: string;
  anthropicUpstream: string;
  mcpUpstream?: string;
  mcpTransport: McpTransport;
  mcpSessionId: string;
}): Cassette {
  return createCassette(input.name, {
    meta: {
      generator: GENERATOR,
      description: input.description ?? "Recorded by cassette-cli",
      openaiUpstream: input.openaiUpstream,
      anthropicUpstream: input.anthropicUpstream,
      ...(input.mcpUpstream !== undefined ? { mcpUpstream: input.mcpUpstream } : {}),
      mcpTransport: input.mcpTransport,
      mcpSessionId: input.mcpSessionId,
    },
  });
}

function mcpDraft(
  session: McpSession,
  call: McpCall,
  timing: { offsetMs: number; durationMs: number },
  outcome: {
    response?: JsonRpcResponse;
    error?: { type: "transport" | "protocol"; message: string };
    status?: number;
    headers?: Record<string, string>;
  },
): McpDraft {
  const response = outcome.response !== undefined && isRequest(call.message) ? outcome.response : undefined;
  const error = outcome.error;
  if (call.envelope === undefined) {
    return {
      kind: "mcp",
      transport: "stdio",
      session,
      direction: "client-to-server",
      message: call.message,
      timing,
      ...(response !== undefined ? { response } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }
  return {
    kind: "mcp",
    transport: "streamable-http",
    session,
    direction: "client-to-server",
    message: call.message,
    timing,
    http: {
      request: call.envelope,
      ...(outcome.status !== undefined
        ? { response: { status: outcome.status, headers: outcome.headers ?? {} } }
        : {}),
    },
    ...(response !== undefined ? { response } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function fromRecordedHttp(interaction: Interaction | undefined): HttpResult {
  if (interaction === undefined || (interaction.kind !== "llm" && interaction.kind !== "http")) {
    return {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { error: { message: "Matched frame was not an HTTP response" } },
    };
  }
  if (interaction.response === undefined) {
    const message = interaction.error?.message ?? "Recorded LLM call has no response";
    return { status: 502, headers: { "content-type": "application/json; charset=utf-8" }, body: { error: { message } } };
  }
  return {
    status: interaction.response.status,
    headers: interaction.response.headers,
    body: interaction.response.body,
  };
}

function fromRecordedMcp(interaction: Interaction | undefined, message: JsonRpcMessage): HttpResult {
  if (interaction === undefined || interaction.kind !== "mcp") {
    return {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { error: { message: "Matched frame was not an MCP response" } },
    };
  }
  if (!isRequest(message)) {
    return { status: 202, headers: {}, body: undefined };
  }
  if (interaction.response === undefined) {
    const text = interaction.error?.message ?? "Recorded MCP call has no response";
    return { status: 502, headers: { "content-type": "application/json; charset=utf-8" }, body: { error: { message: text } } };
  }
  return {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: { ...interaction.response, id: message.id },
  };
}

function toHttpResponse(result: HttpResult): HttpResponse {
  const response: HttpResponse = { status: result.status, headers: result.headers };
  if (result.body !== undefined) {
    response.body = result.body;
  }
  return response;
}

function divergedHttp(divergence: Divergence): HttpResult {
  return {
    status: 409,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: { error: { type: "cassette_diverged", message: divergence.message } },
  };
}

function focusDiff(expected: Interaction, request: MatchRequest): string {
  const received = focusOfRequest(request);
  const left = canonicalize(focusOf(expected));
  const right = canonicalize(received);
  if (left === right) {
    return "";
  }
  return `expected ${left}\nreceived ${right}`;
}

function focusOfRequest(request: MatchRequest): unknown {
  switch (request.kind) {
    case "llm":
    case "http":
      return {
        method: request.request.method,
        url: request.request.url,
        body: request.request.body ?? null,
      };
    case "mcp":
      return {
        method: request.message.method,
        params: request.message.params ?? null,
      };
    default:
      return assertNever(request);
  }
}

function isRequest(message: JsonRpcMessage): message is JsonRpcMessage & { id: string | number } {
  return Object.hasOwn(message, "id");
}

function hybridVerdict(sameTools: boolean, sameFinalState: boolean): string {
  if (sameTools && sameFinalState) {
    return "The agent took the same tool trajectory and reached the same final state.";
  }
  if (sameTools && !sameFinalState) {
    return "The agent took the same tool trajectory and reached a different final state.";
  }
  if (!sameTools && sameFinalState) {
    return "The agent took a different tool trajectory and reached the same final state.";
  }
  return "The agent took a different tool trajectory and reached a different final state.";
}
