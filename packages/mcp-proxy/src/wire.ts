import type { JsonRpcMessage, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from "agent-cassette-core";

import { McpProxyError } from "./errors.js";

export type JsonRpcId = string | number;

export type WireMessage =
  | { type: "request"; message: JsonRpcRequest }
  | { type: "notification"; message: JsonRpcNotification }
  | { type: "response"; message: JsonRpcResponse };

const DIVERGENCE_CODE = -32002;

export function parseWire(value: unknown): WireMessage | undefined {
  if (!isRecord(value) || value["jsonrpc"] !== "2.0") {
    return undefined;
  }
  const method = value["method"];
  if (typeof method === "string" && method.length > 0) {
    const params = value["params"];
    if ("id" in value) {
      const id = value["id"];
      if (!isJsonRpcId(id)) {
        return undefined;
      }
      const message: JsonRpcRequest = { jsonrpc: "2.0", id, method };
      if (params !== undefined) {
        message.params = params;
      }
      return { type: "request", message };
    }
    const message: JsonRpcNotification = { jsonrpc: "2.0", method };
    if (params !== undefined) {
      message.params = params;
    }
    return { type: "notification", message };
  }
  if ("method" in value) {
    return undefined;
  }
  const id = value["id"];
  if (!isJsonRpcId(id) && id !== null) {
    return undefined;
  }
  if ("result" in value && !("error" in value)) {
    return { type: "response", message: { jsonrpc: "2.0", id, result: value["result"] } };
  }
  if ("error" in value && !("result" in value) && isErrorObject(value["error"])) {
    const error = value["error"];
    const body: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: cleanError(error),
    };
    return { type: "response", message: body };
  }
  return undefined;
}

export function parseWireText(text: string): WireMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return parseWire(value);
}

export function idKey(id: JsonRpcId | null): string {
  if (id === null) {
    return "null";
  }
  return `${typeof id}:${String(id)}`;
}

export function stringifyMessage(message: JsonRpcMessage | JsonRpcResponse): string {
  return JSON.stringify(message);
}

/** Keep the recorded key order and swap in the live JSON-RPC id. */
export function stringifyResponse(response: JsonRpcResponse, id: JsonRpcId | null): string {
  const source = response as unknown as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    copy[key] = key === "id" ? id : source[key];
  }
  if (!Object.hasOwn(copy, "id")) {
    copy["id"] = id;
  }
  return JSON.stringify(copy);
}

export function syntheticError(id: JsonRpcId | null, message: string, data?: unknown): JsonRpcResponse {
  const error: JsonRpcResponse = {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32000,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
  return error;
}

export function divergenceError(id: JsonRpcId | null, message: string): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: DIVERGENCE_CODE,
      message,
    },
  };
}

export function payloadsMatch(recorded: JsonRpcResponse, live: JsonRpcResponse): boolean {
  return canonicalPayload(recorded) === canonicalPayload(live);
}

export function requestIdOf(message: WireMessage): JsonRpcId | null {
  switch (message.type) {
    case "request":
      return message.message.id;
    case "notification":
      return null;
    case "response":
      return message.message.id;
    default:
      return assertWire(message);
  }
}

function assertWire(message: never): never {
  throw new McpProxyError(`Unexpected wire message: ${JSON.stringify(message)}`);
}

function canonicalPayload(message: JsonRpcResponse): string {
  if ("error" in message) {
    return `error:${canonicalJson(message.error)}`;
  }
  return `result:${canonicalJson(message.result)}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortValue(value[key]);
  }
  return sorted;
}

function cleanError(error: { code: number; message: string; data?: unknown }): {
  code: number;
  message: string;
  data?: unknown;
} {
  if (error.data === undefined) {
    return { code: error.code, message: error.message };
  }
  return { code: error.code, message: error.message, data: error.data };
}

function isErrorObject(value: unknown): value is { code: number; message: string; data?: unknown } {
  if (!isRecord(value) || typeof value["code"] !== "number" || !Number.isInteger(value["code"])) {
    return false;
  }
  return typeof value["message"] === "string";
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
