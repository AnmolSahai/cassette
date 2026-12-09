const REQUEST_DROP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
  // The client's Accept-Encoding must not be forwarded. Undici skips decompression
  // when that header is already set, and a gzip body would then be stored as text.
  "accept-encoding",
])

const RESPONSE_DROP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "content-length",
  "content-encoding",
])

export function flattenHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers === undefined) {
    return out
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue
    }
    const joined = Array.isArray(value) ? value.join(", ") : value
    const existing = out[name]
    out[name] = existing === undefined ? joined : `${existing}, ${joined}`
  }
  return out
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value
    }
  }
  return undefined
}

/**
 * Headers forwarded to the upstream. Auth headers stay; framing headers do not.
 * `accept-encoding` is dropped so the upstream client negotiates and decodes compression.
 */
export function forwardRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (REQUEST_DROP.has(name.toLowerCase())) {
      continue
    }
    out[name] = value
  }
  return out
}

/**
 * Response headers stored and replayed. Content-encoding and content-length are
 * dropped because the body is the decoded payload, not the wire framing.
 */
export function collectResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    if (RESPONSE_DROP.has(key.toLowerCase())) {
      return
    }
    out[key] = value
  })
  return out
}
