import { LlmProxyError } from "./errors.js"

export const DEFAULT_OPENAI_ORIGIN = "https://api.openai.com"
export const DEFAULT_ANTHROPIC_ORIGIN = "https://api.anthropic.com"

export const SUPPORTED_LLM_PATHS = ["/v1/chat/completions", "/v1/responses", "/v1/messages"] as const

export type KnownProvider = "openai" | "anthropic"

export interface LlmUpstreams {
  openai?: string
  anthropic?: string
}

export function isLlmRequestUrl(url: string): boolean {
  return detectProvider(url) !== undefined
}

export function detectProvider(url: string): KnownProvider | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  return detectProviderPath(parsed.pathname)
}

export function detectProviderPath(pathname: string): KnownProvider | undefined {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname
  if (path.endsWith("/chat/completions") || path.endsWith("/responses")) {
    return "openai"
  }
  if (path.endsWith("/messages")) {
    return "anthropic"
  }
  return undefined
}

export function canonicalOrigin(provider: KnownProvider, origins: LlmUpstreams | undefined): string {
  const configured = origins?.[provider]
  const fallback = provider === "openai" ? DEFAULT_OPENAI_ORIGIN : DEFAULT_ANTHROPIC_ORIGIN
  return new URL(configured ?? fallback).origin
}

/**
 * Loopback requests are the local proxy. Store the public provider origin so a
 * cassette recorded through the proxy matches one recorded by the fetch interceptor.
 * Any other host is kept as the client sent it.
 */
export function recordedRequestUrl(
  requestUrl: string,
  provider: KnownProvider,
  origins: LlmUpstreams | undefined,
): string {
  const url = new URL(requestUrl)
  if (!isLoopbackHost(url.hostname)) {
    return url.toString()
  }
  return `${canonicalOrigin(provider, origins)}${url.pathname}${url.search}`
}

/**
 * Forwards canonical provider traffic to `upstreams` when set (a local fake, or a
 * private gateway). Other hosts, such as Azure OpenAI, are forwarded unchanged.
 */
export function forwardRequestUrl(
  recordedUrl: string,
  provider: KnownProvider,
  upstreams: LlmUpstreams | undefined,
  origins: LlmUpstreams | undefined,
): string {
  const upstream = upstreams?.[provider]
  if (upstream === undefined || upstream.length === 0) {
    return recordedUrl
  }
  let recorded: URL
  let base: URL
  try {
    recorded = new URL(recordedUrl)
    base = new URL(upstream)
  } catch {
    throw new LlmProxyError(`Invalid upstream URL for ${provider}`)
  }
  const canonical = new URL(canonicalOrigin(provider, origins))
  if (recorded.hostname !== canonical.hostname) {
    return recordedUrl
  }
  const prefix = base.pathname.replace(/\/$/, "")
  return `${base.origin}${prefix}${recorded.pathname}${recorded.search}`
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
}
