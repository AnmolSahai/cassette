import { assertNever } from "./assertNever.js";
import type { HttpDraft, HttpMatchRequest, InteractionDraft, LlmDraft, LlmMatchRequest, MatchRequest, McpDraft, McpMatchRequest } from "./drafts.js";
import type { MatchView } from "./material.js";
import type {
  HttpInteraction,
  HttpRequest,
  HttpResponse,
  LlmInteraction,
  McpHttpEnvelope,
  McpInteraction,
  McpSession,
} from "./schema.js";
import { normalizeUrl } from "./url.js";

export type LlmContent = Omit<LlmInteraction, "seq" | "id" | "match" | "redactions">;
export type McpContent = Omit<McpInteraction, "seq" | "id" | "match" | "redactions">;
export type HttpContent = Omit<HttpInteraction, "seq" | "id" | "match" | "redactions">;
export type InteractionContent = LlmContent | McpContent | HttpContent;

export function resolveSessionId(request: MatchRequest | InteractionDraft): string {
  switch (request.kind) {
    case "llm":
      return request.sessionId ?? `llm:${request.provider}`;
    case "mcp":
      return request.session.id;
    case "http":
      return request.sessionId ?? "http";
    default:
      return assertNever(request);
  }
}

export function normalizeDraft(draft: InteractionDraft): InteractionContent {
  switch (draft.kind) {
    case "llm":
      return normalizeLlm(draft);
    case "mcp":
      return normalizeMcp(draft);
    case "http":
      return normalizeHttp(draft);
    default:
      return assertNever(draft);
  }
}

export function normalizeMatchRequest(request: MatchRequest): MatchView {
  switch (request.kind) {
    case "llm":
      return normalizeLlmView(request);
    case "mcp":
      return normalizeMcpView(request);
    case "http":
      return normalizeHttpView(request);
    default:
      return assertNever(request);
  }
}

function normalizeLlm(draft: LlmDraft): LlmContent {
  const content: LlmContent = {
    kind: "llm",
    provider: draft.provider,
    session: { id: draft.sessionId ?? `llm:${draft.provider}` },
    request: normalizeHttpRequest(draft.request),
    timing: draft.timing,
  };
  if (draft.response !== undefined) {
    content.response = normalizeHttpResponse(draft.response);
  }
  if (draft.error !== undefined) {
    content.error = draft.error;
  }
  return content;
}

function normalizeLlmView(request: LlmMatchRequest): MatchView {
  return {
    kind: "llm",
    provider: request.provider,
    session: { id: request.sessionId ?? `llm:${request.provider}` },
    request: normalizeHttpRequest(request.request),
  };
}

function normalizeMcp(draft: McpDraft): McpContent {
  const content: McpContent = {
    kind: "mcp",
    transport: draft.transport,
    session: normalizeMcpSession(draft.session),
    direction: draft.direction,
    message: draft.message,
    timing: draft.timing,
  };
  if (draft.response !== undefined) {
    content.response = draft.response;
  }
  if (draft.http !== undefined) {
    content.http = normalizeMcpHttp(draft.http);
  }
  if (draft.error !== undefined) {
    content.error = draft.error;
  }
  return content;
}

function normalizeMcpView(request: McpMatchRequest): MatchView {
  return {
    kind: "mcp",
    transport: request.transport,
    session: normalizeMcpSession(request.session),
    direction: request.direction,
    message: request.message,
  };
}

function normalizeHttp(draft: HttpDraft): HttpContent {
  const content: HttpContent = {
    kind: "http",
    session: { id: draft.sessionId ?? "http" },
    request: normalizeHttpRequest(draft.request),
    timing: draft.timing,
  };
  if (draft.response !== undefined) {
    content.response = normalizeHttpResponse(draft.response);
  }
  if (draft.error !== undefined) {
    content.error = draft.error;
  }
  return content;
}

function normalizeHttpView(request: HttpMatchRequest): MatchView {
  return {
    kind: "http",
    session: { id: request.sessionId ?? "http" },
    request: normalizeHttpRequest(request.request),
  };
}

function normalizeHttpRequest(request: HttpRequest): HttpRequest {
  const normalized: HttpRequest = {
    method: request.method.toUpperCase(),
    url: normalizeUrl(request.url),
    headers: normalizeHeaders(request.headers),
  };
  if (request.body !== undefined) {
    normalized.body = request.body;
  }
  return normalized;
}

function normalizeHttpResponse(response: HttpResponse): HttpResponse {
  const normalized: HttpResponse = {
    status: response.status,
    headers: normalizeHeaders(response.headers),
  };
  if (response.body !== undefined) {
    normalized.body = response.body;
  }
  return normalized;
}

function normalizeMcpHttp(http: McpHttpEnvelope): McpHttpEnvelope {
  const request = {
    method: http.request.method.toUpperCase(),
    url: normalizeUrl(http.request.url),
    headers: normalizeHeaders(http.request.headers),
  };
  if (http.response === undefined) {
    return { request };
  }
  return {
    request,
    response: {
      status: http.response.status,
      headers: normalizeHeaders(http.response.headers),
    },
  };
}

function normalizeMcpSession(session: McpSession): McpSession {
  if (session.protocolVersion === undefined) {
    return { id: session.id };
  }
  return { id: session.id, protocolVersion: session.protocolVersion };
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    const existing = out[name];
    out[name] = existing === undefined ? value : `${existing}, ${value}`;
  }
  return out;
}
