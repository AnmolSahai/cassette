import type { JsonRpcId } from "./wire.js";

/**
 * One MCP tool fault. `occurrence` is 1-based and, when omitted, matches every
 * call of that tool. `server` limits the fault to one named MCP session.
 */
export interface ToolFault {
  tool: string;
  server?: string;
  occurrence?: number;
  action: "error" | "timeout" | "ratelimit" | "latency";
  /** `error` action. An integer string is a JSON-RPC code. Anything else is the tool error text. */
  error?: string;
  ms?: number;
}

/** Shared with the LLM proxy so one replay can open a recovery path after either kind of fault. */
export interface FaultRecovery {
  active(): boolean;
  activate(): void;
}

export interface ToolFaultEvent {
  scope: "tool";
  server?: string;
  name: string;
  occurrence: number;
  action: ToolFault["action"];
  detail: string;
}

export interface ToolFaultBody {
  status: number;
  headers: Record<string, string>;
  json?: string;
  delayMs?: number;
  drop?: boolean;
}

export function selectToolFault(
  faults: readonly ToolFault[],
  server: string | undefined,
  tool: string,
  occurrence: number,
): ToolFault | undefined {
  return faults.find((fault) => {
    if (fault.tool !== tool) {
      return false;
    }
    if (fault.server !== undefined && fault.server !== server) {
      return false;
    }
    if (fault.occurrence !== undefined && fault.occurrence !== occurrence) {
      return false;
    }
    return true;
  });
}

export function toolCallName(method: string, params: unknown): string | undefined {
  if (method !== "tools/call" || !isRecord(params)) {
    return undefined;
  }
  const name = params["name"];
  if (typeof name !== "string" || name.length === 0) {
    return undefined;
  }
  return name;
}

export function describeToolFault(fault: ToolFault, server: string | undefined, occurrence: number): ToolFaultEvent {
  return {
    scope: "tool",
    ...(server !== undefined ? { server } : {}),
    name: fault.tool,
    occurrence,
    action: fault.action,
    detail: faultDetail(fault),
  };
}

/** Body a real MCP server would return for this fault. Latency has no body of its own. */
export function toolFaultBody(fault: ToolFault, id: JsonRpcId): ToolFaultBody {
  switch (fault.action) {
    case "error":
      return errorBody(fault.error ?? "error", id);
    case "timeout":
      return { status: 504, headers: {}, delayMs: fault.ms ?? 0, drop: true };
    case "ratelimit":
      return {
        status: 429,
        headers: { "retry-after": "1", "content-type": "application/json" },
        json: JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: "Too Many Requests",
            data: { httpStatus: 429 },
          },
        }),
      };
    case "latency":
      return { status: 200, headers: {}, delayMs: fault.ms ?? 0 };
    default: {
      const unexpected: never = fault.action;
      throw new Error(`Unexpected tool fault ${String(unexpected)}`);
    }
  }
}

export function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorBody(value: string, id: JsonRpcId): ToolFaultBody {
  if (/^-?\d+$/.test(value)) {
    const code = Number(value);
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      json: JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code, message: jsonRpcMessage(code) },
      }),
    };
  }
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    json: JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: value }],
        isError: true,
      },
    }),
  };
}

function faultDetail(fault: ToolFault): string {
  switch (fault.action) {
    case "error":
      return fault.error ?? "error";
    case "timeout":
      return `${fault.ms ?? 0}ms`;
    case "ratelimit":
      return "429";
    case "latency":
      return `${fault.ms ?? 0}ms`;
    default: {
      const unexpected: never = fault.action;
      return String(unexpected);
    }
  }
}

function jsonRpcMessage(code: number): string {
  switch (code) {
    case -32700:
      return "Parse error";
    case -32600:
      return "Invalid Request";
    case -32601:
      return "Method not found";
    case -32602:
      return "Invalid params";
    case -32603:
      return "Internal error";
    default:
      return `JSON-RPC error ${code}`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
