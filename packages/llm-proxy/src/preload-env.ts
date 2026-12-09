import type { CassetteMode } from "agent-cassette-core"

import { LlmProxyError } from "./errors.js"
import { installLlmFetchInterceptor, type LlmFetchInterceptor } from "./interceptor.js"
import { createLlmSession, type LlmSession, type LlmSessionOptions } from "./session.js"

/** Package export passed to `node --import`. */
export const LLM_PRELOAD_SPECIFIER = "agent-cassette-llm-proxy/preload"

export interface LlmPreloadEnvInput {
  mode: CassetteMode
  cassettePath: string
  recordTo?: string
  upstreams?: LlmSessionOptions["upstreams"]
  name?: string
  recordedAt?: string
  preserveTiming?: boolean
  timeoutMs?: number
  /** Share `cassettePath` with another process through a file lock. */
  sharedWriter?: boolean
  /** Where strict replay writes the seqs it consumed. */
  consumedPath?: string
}

/**
 * Environment variables the CLI should set before spawning an agent with
 * `node --import agent-cassette-llm-proxy/preload`.
 */
export function llmPreloadEnv(options: LlmPreloadEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    CASSETTE_MODE: options.mode,
    CASSETTE_PATH: options.cassettePath,
  }
  assign(env, "CASSETTE_RECORD_TO", options.recordTo)
  assign(env, "CASSETTE_UPSTREAM_OPENAI", options.upstreams?.openai)
  assign(env, "CASSETTE_UPSTREAM_ANTHROPIC", options.upstreams?.anthropic)
  assign(env, "CASSETTE_NAME", options.name)
  assign(env, "CASSETTE_RECORDED_AT", options.recordedAt)
  if (options.preserveTiming === true) {
    env.CASSETTE_PRESERVE_TIMING = "1"
  }
  if (options.timeoutMs !== undefined) {
    env.CASSETTE_TIMEOUT_MS = String(options.timeoutMs)
  }
  if (options.sharedWriter === true) {
    env.CASSETTE_SHARED_WRITER = "1"
  }
  assign(env, "CASSETTE_CONSUMED_PATH", options.consumedPath)
  return env
}

export async function installLlmPreloadFromEnv(env: NodeJS.ProcessEnv): Promise<{
  session: LlmSession
  interceptor: LlmFetchInterceptor
}> {
  const cassettePath = env.CASSETTE_PATH
  if (cassettePath === undefined || cassettePath.length === 0) {
    throw new LlmProxyError("agent-cassette-llm-proxy/preload requires CASSETTE_PATH")
  }
  const mode = parseMode(env.CASSETTE_MODE)
  const openai = emptyToUndefined(env.CASSETTE_UPSTREAM_OPENAI)
  const anthropic = emptyToUndefined(env.CASSETTE_UPSTREAM_ANTHROPIC)
  const session = await createLlmSession({
    mode,
    cassettePath,
    ...(emptyToUndefined(env.CASSETTE_RECORD_TO) !== undefined
      ? { recordTo: env.CASSETTE_RECORD_TO }
      : {}),
    ...(openai !== undefined || anthropic !== undefined
      ? { upstreams: { ...(openai !== undefined ? { openai } : {}), ...(anthropic !== undefined ? { anthropic } : {}) } }
      : {}),
    ...(emptyToUndefined(env.CASSETTE_NAME) !== undefined ? { name: env.CASSETTE_NAME } : {}),
    ...(emptyToUndefined(env.CASSETTE_RECORDED_AT) !== undefined ? { recordedAt: env.CASSETTE_RECORDED_AT } : {}),
    preserveTiming: env.CASSETTE_PRESERVE_TIMING === "1" || env.CASSETTE_PRESERVE_TIMING === "true",
    ...(parseOptionalInt(env.CASSETTE_TIMEOUT_MS) !== undefined
      ? { timeoutMs: parseOptionalInt(env.CASSETTE_TIMEOUT_MS) }
      : {}),
    ...(env.CASSETTE_SHARED_WRITER === "1" || env.CASSETTE_SHARED_WRITER === "true" ? { sharedWriter: true } : {}),
    ...(emptyToUndefined(env.CASSETTE_CONSUMED_PATH) !== undefined
      ? { consumedPath: env.CASSETTE_CONSUMED_PATH }
      : {}),
    onFailure(error) {
      process.stderr.write(`CASSETTE DIVERGED\n${error.message}\n`)
    },
  })
  return { session, interceptor: installLlmFetchInterceptor(session) }
}

function parseMode(value: string | undefined): CassetteMode {
  if (value === undefined || value === "") {
    return "record"
  }
  if (value === "record" || value === "replay-strict" || value === "replay-hybrid") {
    return value
  }
  throw new LlmProxyError(
    `CASSETTE_MODE must be record, replay-strict, or replay-hybrid. Received "${value}".`,
  )
}

function assign(env: Record<string, string>, key: string, value: string | undefined): void {
  if (value !== undefined && value.length > 0) {
    env[key] = value
  }
}

function emptyToUndefined(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined
  }
  return value
}

function parseOptionalInt(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new LlmProxyError(`CASSETTE_TIMEOUT_MS must be a non-negative integer. Received "${value}".`)
  }
  return parsed
}
