import { CassetteFormatError } from "./errors.js";
import { isPlainObject } from "./plainObject.js";

const CASSETTE_KEYS = ["version", "name", "recordedAt", "meta", "interactions"];
const INTERACTION_KEYS = [
  "seq",
  "id",
  "kind",
  "provider",
  "transport",
  "session",
  "direction",
  "message",
  "request",
  "response",
  "http",
  "error",
  "timing",
  "match",
  "redactions",
];
const MATCH_KEYS = ["inputHash", "chainHash", "occurrence", "sequence"];
const TIMING_KEYS = ["offsetMs", "durationMs", "streamChunkOffsetsMs"];
const SESSION_KEYS = ["id", "protocolVersion"];
const HTTP_REQUEST_KEYS = ["method", "url", "headers", "body"];
const HTTP_RESPONSE_KEYS = ["status", "headers", "body"];
const REDACTION_KEYS = ["path", "redactor"];
const INTERACTION_ERROR_KEYS = ["type", "message"];
const JSONRPC_ERROR_KEYS = ["code", "message", "data"];
const ENVELOPE_KEYS = ["request", "response"];

/** Pretty-print with stable key order and a trailing newline. */
export function serializeValue(value: unknown): string {
  return `${printValue(value, 0)}\n`;
}

function printValue(value: unknown, depth: number): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CassetteFormatError("Cannot serialize a non-finite number");
      }
      if (Object.is(value, -0)) {
        return "0";
      }
      return JSON.stringify(value);
    case "bigint":
    case "symbol":
    case "function":
    case "undefined":
      throw new CassetteFormatError(`Cannot serialize ${typeof value}`);
    case "object":
      return printObject(value, depth);
    default:
      throw new CassetteFormatError(`Cannot serialize ${typeof value}`);
  }
}

function printObject(value: object, depth: number): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }
    const items = value.map((item) => `${indent(depth + 1)}${printValue(item, depth + 1)}`);
    return `[\n${items.join(",\n")}\n${indent(depth)}]`;
  }
  if (!isPlainObject(value)) {
    throw new CassetteFormatError("Cannot serialize a non-plain object");
  }
  const keys = orderKeys(Object.keys(value).filter((key) => value[key] !== undefined), preferredFor(value));
  if (keys.length === 0) {
    return "{}";
  }
  const entries = keys.map((key) => {
    const child = value[key];
    return `${indent(depth + 1)}${JSON.stringify(key)}: ${printValue(child, depth + 1)}`;
  });
  return `{\n${entries.join(",\n")}\n${indent(depth)}}`;
}

function preferredFor(value: Record<string, unknown>): readonly string[] | undefined {
  if ((value["version"] === 1 || value["version"] === 1.1) && Array.isArray(value["interactions"])) {
    return CASSETTE_KEYS;
  }
  if (typeof value["kind"] === "string" && typeof value["seq"] === "number" && isPlainObject(value["match"])) {
    return INTERACTION_KEYS;
  }
  if (
    typeof value["inputHash"] === "string" &&
    typeof value["chainHash"] === "string" &&
    typeof value["occurrence"] === "number"
  ) {
    return MATCH_KEYS;
  }
  if (typeof value["offsetMs"] === "number" && typeof value["durationMs"] === "number" && isTiming(value)) {
    return TIMING_KEYS;
  }
  if (value["jsonrpc"] === "2.0") {
    if ("error" in value) {
      return ["jsonrpc", "id", "error"];
    }
    if ("result" in value) {
      return ["jsonrpc", "id", "result"];
    }
    if ("id" in value) {
      return ["jsonrpc", "id", "method", "params"];
    }
    return ["jsonrpc", "method", "params"];
  }
  if (typeof value["path"] === "string" && typeof value["redactor"] === "string" && Object.keys(value).length === 2) {
    return REDACTION_KEYS;
  }
  if (typeof value["method"] === "string" && typeof value["url"] === "string" && isPlainObject(value["headers"])) {
    return HTTP_REQUEST_KEYS;
  }
  if (typeof value["status"] === "number" && isPlainObject(value["headers"]) && !("url" in value)) {
    return HTTP_RESPONSE_KEYS;
  }
  if (isSession(value)) {
    return SESSION_KEYS;
  }
  if (isInteractionError(value)) {
    return INTERACTION_ERROR_KEYS;
  }
  if (isJsonRpcErrorObject(value)) {
    return JSONRPC_ERROR_KEYS;
  }
  if (isPlainObject(value["request"]) && Object.keys(value).every((key) => key === "request" || key === "response")) {
    return ENVELOPE_KEYS;
  }
  return undefined;
}

function isTiming(value: Record<string, unknown>): boolean {
  return Object.keys(value).every(
    (key) => key === "offsetMs" || key === "durationMs" || key === "streamChunkOffsetsMs",
  );
}

function isSession(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  if (typeof value["id"] !== "string" || keys.length === 0 || keys.length > 2) {
    return false;
  }
  return keys.every((key) => key === "id" || key === "protocolVersion");
}

function isInteractionError(value: Record<string, unknown>): boolean {
  if (typeof value["message"] !== "string") {
    return false;
  }
  const type = value["type"];
  if (type !== "timeout" && type !== "transport" && type !== "protocol" && type !== "cancelled") {
    return false;
  }
  return Object.keys(value).every((key) => key === "type" || key === "message");
}

function isJsonRpcErrorObject(value: Record<string, unknown>): boolean {
  if (typeof value["code"] !== "number" || typeof value["message"] !== "string") {
    return false;
  }
  return Object.keys(value).every((key) => key === "code" || key === "message" || key === "data");
}

function orderKeys(keys: readonly string[], preferred: readonly string[] | undefined): string[] {
  if (preferred === undefined) {
    return [...keys].sort(compareString);
  }
  const rank = new Map<string, number>();
  preferred.forEach((key, index) => {
    rank.set(key, index);
  });
  return [...keys].sort((left, right) => {
    const leftRank = rank.get(left);
    const rightRank = rank.get(right);
    if (leftRank !== undefined && rightRank !== undefined) {
      return leftRank - rightRank;
    }
    if (leftRank !== undefined) {
      return -1;
    }
    if (rightRank !== undefined) {
      return 1;
    }
    return compareString(left, right);
  });
}

function compareString(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function indent(depth: number): string {
  return "  ".repeat(depth);
}
