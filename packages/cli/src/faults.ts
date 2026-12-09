import type { LlmFault } from "agent-cassette-llm-proxy";
import type { ToolFault } from "agent-cassette-mcp-proxy";

import type { ReportedFault } from "./wiring.js";

export interface ParsedFaults {
  tools: ToolFault[];
  llm: LlmFault[];
}

export function parseFaultSpecs(specs: readonly string[]): ParsedFaults {
  const tools: ToolFault[] = [];
  const llm: LlmFault[] = [];
  for (const spec of specs) {
    const parsed = parseFaultSpec(spec);
    if (parsed.kind === "tool") {
      tools.push(parsed.fault);
    } else {
      llm.push(parsed.fault);
    }
  }
  return { tools, llm };
}

export function formatFaultReport(
  events: readonly ReportedFault[],
  options: { configured: number; recovery: boolean; mode: "replay-strict" | "replay-hybrid" | "record" },
): string {
  if (options.configured === 0 && events.length === 0) {
    return "";
  }
  const lines = ["FAULTS"];
  if (events.length === 0) {
    lines.push("  no fault matched a replayed call");
  }
  for (const event of events) {
    const server = event.server !== undefined && event.server.length > 0 ? `${event.server} ` : "";
    const who = event.scope === "llm" ? "llm" : `tool ${event.name}`;
    lines.push(`  ${server}${who} call ${event.occurrence}: ${event.action} ${event.detail}`);
  }
  if (options.recovery && options.mode === "replay-hybrid") {
    lines.push(
      "Faults were injected, so the hybrid trajectory check is informational. Assert on the agent's behavior.",
    );
  } else if (options.recovery) {
    lines.push("Strict replay did not fail on the recovery path after these faults.");
  }
  return lines.join("\n");
}

function parseFaultSpec(spec: string): { kind: "tool"; fault: ToolFault } | { kind: "llm"; fault: LlmFault } {
  const trimmed = spec.trim();
  if (trimmed.length === 0) {
    throw new Error("A --fault spec is empty.");
  }
  if (trimmed.startsWith("llm")) {
    return { kind: "llm", fault: parseLlm(trimmed) };
  }
  return { kind: "tool", fault: parseTool(trimmed) };
}

function parseLlm(spec: string): LlmFault {
  const match = /^llm(?:@([1-9]\d*))?=(error:(\d+)\|([A-Za-z0-9_-]+)|ratelimit)$/.exec(spec);
  if (match === null) {
    throw new Error(
      `Invalid fault "${spec}". Expected llm=error:<status>|<type>, llm=ratelimit, or the same with @<n>.`,
    );
  }
  const occurrence = match[1] === undefined ? undefined : Number(match[1]);
  if (match[2] === "ratelimit") {
    return { action: "ratelimit", ...(occurrence !== undefined ? { occurrence } : {}) };
  }
  const status = Number(match[3]);
  const errorType = match[4];
  if (errorType === undefined || !Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error(`Invalid LLM fault "${spec}". The status must be an HTTP code from 100 to 599.`);
  }
  return {
    action: "error",
    status,
    errorType,
    ...(occurrence !== undefined ? { occurrence } : {}),
  };
}

function parseTool(spec: string): ToolFault {
  let rest = spec;
  let server: string | undefined;
  if (rest.startsWith("server:")) {
    const marker = ":tool:";
    const at = rest.indexOf(marker);
    if (at <= "server:".length) {
      throw new Error(`Invalid fault "${spec}". Expected server:<name>:tool:<name>=<action>.`);
    }
    server = rest.slice("server:".length, at);
    rest = rest.slice(at + 1);
  }
  if (!rest.startsWith("tool:")) {
    throw new Error(
      `Invalid fault "${spec}". Expected tool:<name>=error:<message>, timeout:<ms>, ratelimit, or latency:<ms>.`,
    );
  }
  rest = rest.slice("tool:".length);
  const eq = rest.indexOf("=");
  if (eq <= 0) {
    throw new Error(`Invalid fault "${spec}". A tool fault needs =<action>.`);
  }
  const head = rest.slice(0, eq);
  const tail = rest.slice(eq + 1);
  const at = head.lastIndexOf("@");
  const tool = (at === -1 ? head : head.slice(0, at)).trim();
  const occurrenceText = at === -1 ? undefined : head.slice(at + 1);
  if (tool.length === 0) {
    throw new Error(`Invalid fault "${spec}". The tool name is empty.`);
  }
  let occurrence: number | undefined;
  if (occurrenceText !== undefined) {
    if (!/^[1-9]\d*$/.test(occurrenceText)) {
      throw new Error(`Invalid fault "${spec}". @<n> must be a positive integer.`);
    }
    occurrence = Number(occurrenceText);
  }
  const action = parseToolAction(spec, tail);
  return {
    tool,
    ...action,
    ...(server !== undefined ? { server } : {}),
    ...(occurrence !== undefined ? { occurrence } : {}),
  };
}

function parseToolAction(
  spec: string,
  tail: string,
): Pick<ToolFault, "action" | "error" | "ms"> {
  if (tail === "ratelimit") {
    return { action: "ratelimit" };
  }
  if (tail.startsWith("error:")) {
    const message = tail.slice("error:".length);
    if (message.length === 0) {
      throw new Error(`Invalid fault "${spec}". error: needs a code or a message.`);
    }
    return { action: "error", error: message };
  }
  if (tail.startsWith("timeout:")) {
    return { action: "timeout", ms: parseMs(spec, tail.slice("timeout:".length)) };
  }
  if (tail.startsWith("latency:")) {
    return { action: "latency", ms: parseMs(spec, tail.slice("latency:".length)) };
  }
  throw new Error(
    `Invalid fault "${spec}". The action must be error:<message>, timeout:<ms>, ratelimit, or latency:<ms>.`,
  );
}

function parseMs(spec: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`Invalid fault "${spec}". The delay must be a positive number of milliseconds.`);
  }
  const ms = Number(value);
  if (ms > 600_000) {
    throw new Error(`Invalid fault "${spec}". The delay must be at most 600000 milliseconds.`);
  }
  return ms;
}
