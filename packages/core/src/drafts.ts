import type {
  Direction,
  HttpRequest,
  HttpResponse,
  InteractionError,
  JsonRpcMessage,
  JsonRpcResponse,
  McpHttpEnvelope,
  McpSession,
  McpTransport,
  Provider,
  Timing,
} from "./schema.js";

export interface LlmDraft {
  kind: "llm";
  provider: Provider;
  sessionId?: string;
  request: HttpRequest;
  response?: HttpResponse;
  error?: InteractionError;
  timing: Timing;
  id?: string;
}

export interface McpDraft {
  kind: "mcp";
  transport: McpTransport;
  session: McpSession;
  direction: Direction;
  message: JsonRpcMessage;
  response?: JsonRpcResponse;
  http?: McpHttpEnvelope;
  error?: InteractionError;
  timing: Timing;
  id?: string;
}

export interface HttpDraft {
  kind: "http";
  sessionId?: string;
  request: HttpRequest;
  response?: HttpResponse;
  error?: InteractionError;
  timing: Timing;
  id?: string;
}

export type InteractionDraft = LlmDraft | McpDraft | HttpDraft;

export interface LlmMatchRequest {
  kind: "llm";
  provider: Provider;
  sessionId?: string;
  request: HttpRequest;
}

export interface McpMatchRequest {
  kind: "mcp";
  transport: McpTransport;
  session: McpSession;
  direction: Direction;
  message: JsonRpcMessage;
  http?: McpHttpEnvelope;
}

export interface HttpMatchRequest {
  kind: "http";
  sessionId?: string;
  request: HttpRequest;
}

export type MatchRequest = LlmMatchRequest | McpMatchRequest | HttpMatchRequest;
