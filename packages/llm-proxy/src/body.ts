import { Readable } from "node:stream"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"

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

type Compression = "gzip" | "deflate" | "br"

/**
 * Decode a response body when the upstream left it compressed.
 * Gzip is decoded only when the bytes start with the gzip magic number, so a
 * stale `content-encoding: gzip` on an already-decoded body is left alone.
 */
export function maybeDecompress(
  body: ReadableStream<Uint8Array> | null,
  encoding: string | undefined,
): ReadableStream<Uint8Array> {
  if (body === null) {
    return emptyStream()
  }
  const kind = compressionOf(encoding)
  if (kind === undefined) {
    return body
  }
  if (kind === "gzip") {
    return decompressGzipIfMagic(body)
  }
  return pipeCompressed(body, kind)
}

export function compressionOf(encoding: string | undefined): Compression | undefined {
  if (encoding === undefined) {
    return undefined
  }
  const first = encoding.split(",")[0]?.trim().toLowerCase()
  if (first === "gzip" || first === "x-gzip") {
    return "gzip"
  }
  if (first === "deflate") {
    return "deflate"
  }
  if (first === "br") {
    return "br"
  }
  return undefined
}

function decompressGzipIfMagic(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const reader = body.getReader()
      try {
        const prefix = await readAtLeast(reader, 2)
        if (prefix.chunks.length === 0) {
          controller.close()
          return
        }
        const head = concatBytes(prefix.chunks)
        if (!isGzip(head)) {
          await enqueueRest(controller, prefix.chunks, reader)
          controller.close()
          return
        }
        const combined = prefixStream(prefix.chunks, reader)
        const gunzip = Readable.fromWeb(combined).pipe(createGunzip())
        for await (const piece of gunzip) {
          controller.enqueue(Buffer.from(piece as Uint8Array))
        }
        controller.close()
      } catch (err) {
        controller.error(err instanceof Error ? err : new Error("gzip decode failed"))
      }
    },
  })
}

function pipeCompressed(body: ReadableStream<Uint8Array>, kind: "deflate" | "br"): ReadableStream<Uint8Array> {
  const decompressor = kind === "deflate" ? createInflate() : createBrotliDecompress()
  const decoded = Readable.fromWeb(body).pipe(decompressor)
  return Readable.toWeb(decoded) as ReadableStream<Uint8Array>
}

function isGzip(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
}

async function readAtLeast(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  min: number,
): Promise<{ chunks: Uint8Array[] }> {
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < min) {
    const next = await reader.read()
    if (next.done) {
      return { chunks }
    }
    chunks.push(next.value)
    total += next.value.byteLength
  }
  return { chunks }
}

function prefixStream(
  prefix: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      try {
        await enqueueRest(controller, prefix, reader)
        controller.close()
      } catch (err) {
        controller.error(err instanceof Error ? err : new Error("compressed body failed"))
      }
    },
  })
}

async function enqueueRest(
  controller: ReadableStreamDefaultController<Uint8Array>,
  prefix: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  for (const chunk of prefix) {
    controller.enqueue(chunk)
  }
  for (;;) {
    const next = await reader.read()
    if (next.done) {
      return
    }
    controller.enqueue(next.value)
  }
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
}
