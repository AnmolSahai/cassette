import { headerValue } from "./headers.js"

export function isEventStream(contentType: string | undefined): boolean {
  return contentType !== undefined && contentType.toLowerCase().includes("text/event-stream")
}

export function toBytes(body: Uint8Array | string | undefined): Uint8Array | undefined {
  if (body === undefined) {
    return undefined
  }
  if (typeof body === "string") {
    return Buffer.from(body)
  }
  return body
}

/**
 * Parses an HTTP body for the cassette. Event streams stay raw text so tool-call
 * deltas are not rebuilt. JSON objects are parsed once; nested strings such as
 * OpenAI tool-call `arguments` stay strings.
 */
export function decodeHttpBody(bytes: Uint8Array, contentType: string | undefined): unknown {
  if (bytes.byteLength === 0) {
    return undefined
  }
  const text = Buffer.from(bytes).toString("utf8")
  if (isEventStream(contentType)) {
    return text
  }
  if (!shouldParseJson(contentType, text)) {
    return text
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export function encodeHttpBody(body: unknown): Uint8Array {
  if (body === undefined) {
    return new Uint8Array()
  }
  if (typeof body === "string") {
    return Buffer.from(body)
  }
  return Buffer.from(JSON.stringify(body))
}

export function contentTypeOf(headers: Record<string, string>): string | undefined {
  return headerValue(headers, "content-type")
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array()
  }
  if (chunks.length === 1) {
    const only = chunks[0]
    return only ?? new Uint8Array()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

function shouldParseJson(contentType: string | undefined, text: string): boolean {
  if (contentType !== undefined && contentType.toLowerCase().includes("application/json")) {
    return true
  }
  if (contentType !== undefined && !contentType.toLowerCase().includes("text/plain")) {
    return false
  }
  const trimmed = text.trimStart()
  return trimmed.startsWith("{") || trimmed.startsWith("[")
}
