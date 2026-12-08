import { STATUS_CODES } from "node:http"

import { Agent, Dispatcher } from "undici"

import { LlmProxyError } from "./errors.js"
import type { LlmSession } from "./session.js"

export interface LlmDispatcherOptions {
  /**
   * Dispatcher for non-LLM traffic. When omitted, an undici Agent is created
   * and closed with this dispatcher.
   */
  fallback?: Dispatcher
}

/**
 * undici dispatcher for `undici.fetch` and `undici.request`.
 * Node's global fetch is patched separately by `installLlmFetchInterceptor`.
 * `close()` closes the fallback dispatcher.
 */
export function createLlmDispatcher(session: LlmSession, options: LlmDispatcherOptions = {}): Dispatcher {
  const ownsFallback = options.fallback === undefined
  const fallback = options.fallback ?? new Agent()
  return new LlmUndiciDispatcher(session, fallback, ownsFallback)
}

class LlmUndiciDispatcher extends Dispatcher {
  constructor(
    private readonly session: LlmSession,
    private readonly fallback: Dispatcher,
    private readonly ownsFallback: boolean,
  ) {
    super()
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    let url: string
    try {
      url = dispatchUrl(options)
    } catch (err) {
      handler.onError?.(err instanceof Error ? err : new Error("Invalid LLM dispatch URL"))
      return true
    }
    if (!this.session.handles(url)) {
      return this.fallback.dispatch(options, handler)
    }
    void this.serve(options, handler, url)
    return true
  }

  override close(): Promise<void> {
    return this.ownsFallback ? this.fallback.close() : Promise.resolve()
  }

  override destroy(): Promise<void>
  override destroy(error: Error | null): Promise<void>
  override destroy(callback: () => void): void
  override destroy(error: Error | null, callback: () => void): void
  override destroy(error?: Error | null | (() => void), callback?: () => void): Promise<void> | void {
    let err: Error | null | undefined
    let done = callback
    if (typeof error === "function") {
      done = error
    } else {
      err = error
    }
    const promise = this.shutdown(err)
    if (done !== undefined) {
      promise.then(
        () => done(),
        () => done(),
      )
      return
    }
    return promise
  }

  private shutdown(error: Error | null | undefined): Promise<void> {
    if (!this.ownsFallback) {
      return Promise.resolve()
    }
    if (error === undefined) {
      return this.fallback.destroy()
    }
    return this.fallback.destroy(error)
  }

  private async serve(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandlers,
    url: string,
  ): Promise<void> {
    const cancel = new AbortController()
    let resumeWait: (() => void) | undefined
    const resume = (): void => {
      const wake = resumeWait
      resumeWait = undefined
      wake?.()
    }
    handler.onConnect?.(() => {
      cancel.abort()
    })
    try {
      const body = await readUndiciBody(options.body ?? null)
      if (cancel.signal.aborted) {
        return
      }
      const result = await this.session.dispatch({
        method: options.method,
        url,
        headers: readHeaderRecord(options.headers ?? null),
        ...(body !== undefined ? { body } : {}),
      })
      if (cancel.signal.aborted) {
        await result.body.cancel()
        return
      }
      handler.onHeaders?.(result.status, rawHeaderList(result.headers), resume, statusText(result.status))
      const reader = result.body.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) {
          break
        }
        if (cancel.signal.aborted) {
          await reader.cancel()
          return
        }
        const more = handler.onData?.(Buffer.from(next.value))
        if (more === false) {
          await new Promise<void>((resolve) => {
            resumeWait = resolve
          })
        }
      }
      handler.onComplete?.(null)
    } catch (err) {
      const error = err instanceof Error ? err : new Error("LLM dispatcher failed")
      handler.onError?.(error)
    }
  }
}

function dispatchUrl(options: Dispatcher.DispatchOptions): string {
  if (options.origin === undefined) {
    throw new LlmProxyError("undici dispatch is missing an origin")
  }
  const origin = options.origin instanceof URL ? options.origin.origin : String(options.origin)
  const path = options.path.startsWith("/") ? options.path : `/${options.path}`
  const url = new URL(path, origin)
  if (options.query !== undefined && options.query !== null) {
    for (const [key, value] of Object.entries(options.query as Record<string, unknown>)) {
      if (value === undefined || value === null) {
        continue
      }
      url.searchParams.append(key, String(value))
    }
  }
  return url.toString()
}

function readHeaderRecord(
  headers: Dispatcher.DispatchOptions["headers"] | null,
): Record<string, string> {
  if (headers == null) {
    return {}
  }
  if (Array.isArray(headers)) {
    return readHeaderList(headers)
  }
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      appendHeader(out, name, value)
    } else if (Array.isArray(value)) {
      appendHeader(out, name, value.join(", "))
    }
  }
  return out
}

function readHeaderList(headers: readonly unknown[]): Record<string, string> {
  const out: Record<string, string> = {}
  const first = headers[0]
  if (Array.isArray(first)) {
    for (const entry of headers) {
      if (!Array.isArray(entry)) {
        continue
      }
      const name = entry[0]
      const value = entry[1]
      if (typeof name === "string" && typeof value === "string") {
        appendHeader(out, name, value)
      }
    }
    return out
  }
  for (let index = 0; index < headers.length; index += 2) {
    const name = headers[index]
    const value = headers[index + 1]
    if (typeof name === "string" && typeof value === "string") {
      appendHeader(out, name, value)
    }
  }
  return out
}

function appendHeader(headers: Record<string, string>, name: string, value: string): void {
  const existing = headers[name]
  headers[name] = existing === undefined ? value : `${existing}, ${value}`
}

async function readUndiciBody(
  body: Dispatcher.DispatchOptions["body"] | null,
): Promise<Uint8Array | undefined> {
  if (body == null) {
    return undefined
  }
  if (typeof body === "string") {
    return emptyAsUndefined(Buffer.from(body))
  }
  if (body instanceof Uint8Array) {
    return emptyAsUndefined(Buffer.from(body))
  }
  if (isAsyncIterable(body)) {
    const chunks: Buffer[] = []
    for await (const chunk of body) {
      if (typeof chunk === "string") {
        chunks.push(Buffer.from(chunk))
      } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        chunks.push(Buffer.from(chunk))
      } else {
        throw new LlmProxyError("Unsupported LLM request body chunk")
      }
    }
    return chunks.length === 0 ? undefined : Buffer.concat(chunks)
  }
  throw new LlmProxyError("Unsupported request body for the LLM dispatcher")
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value
}

function emptyAsUndefined(bytes: Uint8Array): Uint8Array | undefined {
  return bytes.byteLength === 0 ? undefined : bytes
}

function rawHeaderList(headers: Record<string, string>): Buffer[] {
  const list: Buffer[] = []
  for (const [name, value] of Object.entries(headers)) {
    list.push(Buffer.from(name), Buffer.from(value))
  }
  return list
}

function statusText(status: number): string {
  return STATUS_CODES[status] ?? ""
}
