import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODEL = process.env["ANTHROPIC_MODEL"] ?? "claude-haiku-4-5";

export function scenarioId(): string {
  const id = process.env["CASSETTE_BENCH_SCENARIO"];
  if (id === undefined || id.length === 0) {
    throw new Error("CASSETTE_BENCH_SCENARIO is not set");
  }
  return id;
}

export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

export function bridgeCommand(): { command: string; args: string[] } {
  const configured = process.env["CASSETTE_BIN"];
  const bin =
    configured !== undefined && configured.length > 0
      ? configured
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/cli/dist/bin.js");
  return { command: process.execPath, args: [bin, "mcp-bridge"] };
}

export function reportBench(answer: string, inputTokens: number, outputTokens: number): void {
  process.stdout.write(`${JSON.stringify({ answer, inputTokens, outputTokens })}\n`.replace(/^/, "BENCH "));
}

export function toolText(result: unknown): string {
  if (typeof result !== "object" || result === null || !("content" in result)) {
    return JSON.stringify(result);
  }
  const content = result.content;
  if (!Array.isArray(content)) {
    return JSON.stringify(result);
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null && "text" in block && typeof block.text === "string") {
      parts.push(block.text);
      continue;
    }
    parts.push(JSON.stringify(block));
  }
  return parts.join("\n");
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** Official OpenAI SDK base URL includes `/v1`. Cassette's proxy origin does not. */
export function openaiBaseUrl(): string | undefined {
  const value = process.env["OPENAI_BASE_URL"];
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  const base = value.replace(/\/$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

export function anthropicBaseUrl(): string | undefined {
  const value = process.env["ANTHROPIC_BASE_URL"];
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return value.replace(/\/$/, "");
}

/** Vercel AI SDK appends `/messages` and only adds `/v1` for the public Anthropic host. */
export function aiSdkBaseUrl(): string | undefined {
  const base = anthropicBaseUrl();
  if (base === undefined) {
    return undefined;
  }
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

export function fakeHeaders(): Record<string, string> | undefined {
  if (process.env["CASSETTE_BENCH_FAKE"] !== "1") {
    return undefined;
  }
  return { "x-cassette-bench": scenarioId() };
}
