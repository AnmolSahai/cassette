import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export interface FakeRequest {
  method: string
  url: string
  headers: IncomingMessage["headers"]
  body: string
}

export interface FakeLlm {
  url: string
  readonly requests: FakeRequest[]
  hits: number
  setVariant(variant: "recorded" | "live"): void
  close(): Promise<void>
}

const fixtureDir = fileURLToPath(new URL("../../fixtures/", import.meta.url))

export async function startFakeLlm(options: { chunkDelayMs?: number } = {}): Promise<FakeLlm> {
  const chunkDelayMs = options.chunkDelayMs ?? 0
  const fixtures = {
    chat: await readFile(join(fixtureDir, "openai-chat.json"), "utf8"),
    chatSse: await readFile(join(fixtureDir, "openai-chat.sse"), "utf8"),
    responses: await readFile(join(fixtureDir, "openai-responses.json"), "utf8"),
    responsesSse: await readFile(join(fixtureDir, "openai-responses.sse"), "utf8"),
    message: await readFile(join(fixtureDir, "anthropic-message.json"), "utf8"),
    messageSse: await readFile(join(fixtureDir, "anthropic-message.sse"), "utf8"),
  }
  let variant: "recorded" | "live" = "recorded"
  const requests: FakeRequest[] = []
  const state: FakeLlm = {
    url: "",
    requests,
    hits: 0,
    setVariant(next) {
      variant = next
    },
    close: async () => undefined,
  }
  const server = createServer((request, response) => {
    void onRequest(request, response)
  })

  async function onRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = request.url ?? "/"
    const body = await readBody(request)
    requests.push({ method: request.method ?? "GET", url, headers: request.headers, body })
    if (request.method === "GET" && url === "/health") {
      response.writeHead(200, { "content-type": "text/plain" })
      response.end("ok")
      return
    }
    const pathname = url.split("?")[0] ?? url
    let payload = ""
    let sse = false
    if (pathname === "/v1/chat/completions") {
      const parsed = parseJson(body)
      if (parsed.model === "unauthorized") {
        writeJson(response, 401, { error: { message: "invalid api key", type: "invalid_request_error" } })
        return
      }
      if (parsed.model === "slow") {
        await delay(400)
      }
      sse = parsed.stream === true
      payload = sse ? fixtures.chatSse : fixtures.chat
    } else if (pathname === "/v1/responses") {
      const parsed = parseJson(body)
      sse = parsed.stream === true
      payload = sse ? fixtures.responsesSse : fixtures.responses
    } else if (pathname === "/v1/messages") {
      const parsed = parseJson(body)
      sse = parsed.stream === true
      payload = sse ? fixtures.messageSse : fixtures.message
    } else {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: "not found" }))
      return
    }
    state.hits += 1
    const rendered = applyVariant(payload, variant)
    if (!sse) {
      writeRaw(response, 200, "application/json", rendered)
      return
    }
    await writeSse(response, rendered, chunkDelayMs, variant)
  }

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("fake LLM server did not bind a port")
  }
  state.url = `http://127.0.0.1:${address.port}`
  let closed = false
  state.close = () => {
    if (closed) {
      return Promise.resolve()
    }
    closed = true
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
  return state
}

function applyVariant(payload: string, variant: "recorded" | "live"): string {
  if (variant === "recorded") {
    return payload
  }
  return payload.replaceAll("-cassette", "-live").replaceAll("_cassette", "_live")
}

function parseJson(body: string): { stream?: boolean; model?: string } {
  if (body.length === 0) {
    return {}
  }
  try {
    const value = JSON.parse(body) as unknown
    if (typeof value !== "object" || value === null) {
      return {}
    }
    const record = value as { stream?: unknown; model?: unknown }
    return {
      ...(record.stream === true ? { stream: true } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
    }
  } catch {
    return {}
  }
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  writeRaw(response, status, "application/json", JSON.stringify(body))
}

function writeRaw(response: ServerResponse, status: number, contentType: string, payload: string): void {
  response.writeHead(status, {
    "content-type": contentType,
    "x-request-id": "req_cassette",
  })
  response.end(payload)
}

async function writeSse(
  response: ServerResponse,
  payload: string,
  chunkDelayMs: number,
  variant: "recorded" | "live",
): Promise<void> {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "x-request-id": variant === "live" ? "req_live" : "req_cassette",
  })
  const events = payload.split(/\r?\n\r?\n/).filter((event) => event.length > 0)
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] ?? ""
    const separator = payload.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n"
    response.write(`${event}${separator}`)
    if (chunkDelayMs > 0 && index < events.length - 1) {
      await delay(chunkDelayMs)
    }
  }
  response.end()
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk))
    })
    request.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"))
    })
    request.on("error", reject)
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
