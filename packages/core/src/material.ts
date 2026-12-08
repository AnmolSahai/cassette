import { assertNever } from "./assertNever.js";
import { CassetteFormatError } from "./errors.js";
import { isPlainObject } from "./plainObject.js";
import type {
  Direction,
  HttpRequest,
  Interaction,
  JsonRpcMessage,
  McpSession,
  McpTransport,
  Provider,
} from "./schema.js";

/** Fields that identify a request. Responses, headers, and JSON-RPC ids are not part of it. */
export type MatchView =
  | {
      kind: "llm";
      provider: Provider;
      session: { id: string };
      request: HttpRequest;
    }
  | {
      kind: "mcp";
      transport: McpTransport;
      session: McpSession;
      direction: Direction;
      message: JsonRpcMessage;
    }
  | {
      kind: "http";
      session: { id: string };
      request: HttpRequest;
    };

export function asMatchView(value: unknown): MatchView {
  if (!isPlainObject(value)) {
    throw new CassetteFormatError("Expected an interaction object");
  }
  const kind = value["kind"];
  if (kind !== "llm" && kind !== "mcp" && kind !== "http") {
    throw new CassetteFormatError("Redaction removed the interaction kind");
  }
  return value as MatchView;
}

export function matchViewOf(interaction: Interaction): MatchView {
  switch (interaction.kind) {
    case "llm":
      return {
        kind: "llm",
        provider: interaction.provider,
        session: interaction.session,
        request: interaction.request,
      };
    case "mcp":
      return {
        kind: "mcp",
        transport: interaction.transport,
        session: interaction.session,
        direction: interaction.direction,
        message: interaction.message,
      };
    case "http":
      return {
        kind: "http",
        session: interaction.session,
        request: interaction.request,
      };
    default:
      return assertNever(interaction);
  }
}

export function matchMaterial(view: MatchView): unknown {
  switch (view.kind) {
    case "llm":
      return {
        body: view.request.body ?? null,
        kind: "llm",
        method: view.request.method,
        provider: view.provider,
        sessionId: view.session.id,
        url: view.request.url,
      };
    case "mcp":
      return {
        direction: view.direction,
        kind: "mcp",
        messageType: Object.hasOwn(view.message, "id") ? "request" : "notification",
        method: view.message.method,
        params: view.message.params ?? null,
        protocolVersion: view.session.protocolVersion ?? null,
        sessionId: view.session.id,
        transport: view.transport,
      };
    case "http":
      return {
        body: view.request.body ?? null,
        kind: "http",
        method: view.request.method,
        sessionId: view.session.id,
        url: view.request.url,
      };
    default:
      return assertNever(view);
  }
}
