import type { KnownProvider } from "./providers.js"

/** One LLM fault. `occurrence` is 1-based and, when omitted, matches every LLM call. */
export interface LlmFault {
  occurrence?: number
  action: "error" | "ratelimit"
  /** HTTP status for `error`, for example 529. */
  status?: number
  /** Provider error token, for example `overloaded`. */
  errorType?: string
}

export interface FaultRecovery {
  active(): boolean
  activate(): void
}

export interface LlmFaultEvent {
  scope: "llm"
  name: "llm"
  occurrence: number
  action: LlmFault["action"]
  detail: string
}

export interface LlmFaultResponse {
  status: number
  headers: Record<string, string>
  body: string
  event: LlmFaultEvent
}

export function selectLlmFault(faults: readonly LlmFault[], occurrence: number): LlmFault | undefined {
  return faults.find((fault) => fault.occurrence === undefined || fault.occurrence === occurrence)
}

export function llmFaultResponse(
  fault: LlmFault,
  occurrence: number,
  provider: KnownProvider = "anthropic",
): LlmFaultResponse {
  switch (fault.action) {
    case "error": {
      const status = fault.status ?? 500
      const token = fault.errorType ?? "error"
      const type = token.endsWith("_error") ? token : `${token}_error`
      const message = token
        .replace(/_error$/, "")
        .split(/[_-]/)
        .filter((part) => part.length > 0)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ")
      const text = message.length > 0 ? message : "Error"
      const code = token.replace(/_error$/, "")
      return {
        status,
        headers: { "content-type": "application/json" },
        body: providerErrorBody(provider, type, text, code.length > 0 ? code : "error"),
        event: { scope: "llm", name: "llm", occurrence, action: "error", detail: `${status} ${token}` },
      }
    }
    case "ratelimit":
      return {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
        body: providerErrorBody(provider, "rate_limit_error", "Rate limit exceeded", "rate_limit_exceeded"),
        event: { scope: "llm", name: "llm", occurrence, action: "ratelimit", detail: "429" },
      }
    default: {
      const unexpected: never = fault.action
      throw new Error(`Unexpected LLM fault ${String(unexpected)}`)
    }
  }
}

/** OpenAI errors are `{ error: { message, type, param, code } }`. Anthropic wraps that in `{ type: "error" }`. */
function providerErrorBody(provider: KnownProvider, type: string, message: string, code: string): string {
  switch (provider) {
    case "openai":
      return JSON.stringify({ error: { message, type, param: null, code } })
    case "anthropic":
      return JSON.stringify({ type: "error", error: { type, message } })
    default:
      return assertProvider(provider)
  }
}

function assertProvider(provider: never): never {
  throw new Error(`Unexpected provider ${String(provider)}`)
}

/** A boring completion so an agent can finish after a fault changed the rest of the run. */
export function llmRecoveryBody(): string {
  return JSON.stringify({
    id: "cassette-fault-recovery",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "cassette fault recovery" },
      },
    ],
  })
}
