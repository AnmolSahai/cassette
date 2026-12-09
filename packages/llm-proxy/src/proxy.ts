import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"

import { CassetteMismatchError, type CassetteMode } from "agent-cassette-core"

import { LlmProxyError } from "./errors.js"
import { createLlmSession, type LlmDispatchResult, type LlmSession, type LlmSessionOptions } from "./session.js"

export interface LlmProxyOptions extends LlmSessionOptions {
  mode: CassetteMode
  cassettePath: string
  listen: { host: string; port: number }
}

export interface LlmProxy {
  readonly url: string
  readonly port: number
  readonly host: string
  readonly session: LlmSession
  close(): Promise<void>
}

export async function startLlmProxy(options: LlmProxyOptions): Promise<LlmProxy> {
  const session = await createLlmSession(options)
  const server = createServer((request, response) => {
    void handleProxyRequest(session, options, request, response)
  })
  try {
    await listen(server, options.listen.port, options.listen.host)
  } catch (err) {
    await session.close()
    throw err
  }
  const address = server.address()
  if (address === null || typeof address === "string") {
    await session.close()
    throw new LlmProxyError("LLM proxy did not bind a TCP port")
  }
  const host = options.listen.host
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host
  let closed = false
  return {
    url: `http://${publicHost}:${address.port}`,
    port: address.port,
    host,
    session,
    async close() {
      if (closed) {
        return
      }
      closed = true
      await closeServer(server)
      await session.close()
    },
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.closeIdleConnections()
    server.close((err) => {
      if (err !== undefined && "code" in err && err.code === "ERR_SERVER_NOT_RUNNING") {
        resolve()
        return
      }
      if (err !== undefined) {
        reject(err)
        return
      }
      resolve()
    })
  })
}

async function handleProxyRequest(
  session: LlmSession,
  options: LlmProxyOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const url = incomingUrl(request, options.listen.host)
    if (request.method === "GET" && new URL(url).pathname === "/healthz") {
      writeJson(response, 200, { ok: true })
      return
    }
    const body = await readRequestBody(request, options.maxBodyBytes ?? 32 * 1024 * 1024)
    const result = await session.dispatch({
      method: request.method ?? "GET",
      url,
      headers: request.headers,
      body: body.byteLength > 0 ? body : undefined,
    })
    await writeDispatch(response, result)
  } catch (err) {
    writeDispatchError(response, err)
  }
}

function incomingUrl(request: IncomingMessage, host: string): string {
  const raw = request.url ?? "/"
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return raw
  }
  const headerHost = request.headers.host ?? host
  return `http://${headerHost}${raw}`
}

async function readRequestBody(request: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBodyBytes) {
      throw new LlmProxyError("LLM request body exceeds the configured limit", 413)
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

async function writeDispatch(response: ServerResponse, result: LlmDispatchResult): Promise<void> {
  response.writeHead(result.status, result.headers)
  const reader = result.body.getReader()
  const onClose = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  response.on("close", onClose)
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) {
        break
      }
      if (!response.write(Buffer.from(next.value))) {
        await new Promise<void>((resolve) => {
          response.once("drain", resolve)
        })
      }
    }
    response.end()
  } finally {
    response.off("close", onClose)
  }
}

function writeDispatchError(response: ServerResponse, err: unknown): void {
  if (response.headersSent) {
    response.destroy(err instanceof Error ? err : undefined)
    return
  }
  if (err instanceof CassetteMismatchError) {
    writeJson(response, 409, {
      error: { type: "cassette_mismatch", reason: err.reason, message: err.message },
    })
    return
  }
  if (err instanceof LlmProxyError) {
    writeJson(response, err.statusCode, { error: { type: "llm_proxy", message: err.message } })
    return
  }
  const message = err instanceof Error ? err.message : "LLM proxy failed"
  writeJson(response, 500, { error: { type: "llm_proxy", message } })
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, { "content-type": "application/json" })
  response.end(payload)
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}
