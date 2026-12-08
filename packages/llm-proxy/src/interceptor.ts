import { isUpstreamFetch } from "./als.js"
import type { LlmSession } from "./session.js"

export interface LlmFetchInterceptor {
  restore(): void
}

/**
 * Patches `globalThis.fetch` so an agent that uses the default fetch records or
 * replays OpenAI and Anthropic calls without code changes.
 * Create the session first, then install. Upstream fetches are marked so they
 * are not recorded again even if installation order is reversed.
 */
export function installLlmFetchInterceptor(session: LlmSession): LlmFetchInterceptor {
  const previous = globalThis.fetch
  const wrapped: typeof fetch = async (input, init) => {
    if (isUpstreamFetch()) {
      return previous(input, init)
    }
    const url = requestUrl(input)
    if (url === undefined || !session.handles(url)) {
      return previous(input, init)
    }
    const request = new Request(input, init)
    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => {
      headers[key] = value
    })
    const bytes = new Uint8Array(await request.arrayBuffer())
    const result = await session.dispatch({
      method: request.method,
      url: request.url,
      headers,
      body: bytes.byteLength > 0 ? bytes : undefined,
    })
    return new Response(result.body, { status: result.status, headers: result.headers })
  }
  globalThis.fetch = wrapped
  return {
    restore() {
      if (globalThis.fetch === wrapped) {
        globalThis.fetch = previous
      }
    },
  }
}

function requestUrl(input: Parameters<typeof fetch>[0]): string | undefined {
  try {
    if (typeof input === "string") {
      return new URL(input).href
    }
    if (input instanceof URL) {
      return input.href
    }
    return input.url
  } catch {
    return undefined
  }
}
