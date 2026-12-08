import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { startLlmProxy, type LlmProxy } from "./index.js"

const openaiKey = process.env.OPENAI_API_KEY
const anthropicKey = process.env.ANTHROPIC_API_KEY
const openaiModel = process.env.OPENAI_MODEL ?? "gpt-4o-mini"
const anthropicModel = process.env.ANTHROPIC_MODEL ?? "claude-3-5-haiku-latest"

describe.skipIf(openaiKey === undefined || openaiKey.length === 0)("live OpenAI", () => {
  let dir: string
  const open: LlmProxy[] = []

  afterEach(async () => {
    await Promise.all(open.splice(0).map((proxy) => proxy.close()))
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("records a chat completion and replays it strictly", async () => {
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-openai-"))
    const cassettePath = join(dir, "openai.cassette.json")
    const body = { model: openaiModel, messages: [{ role: "user", content: "Reply with the single word hi" }], max_tokens: 8 }
    const recorded = await roundTrip(cassettePath, "/v1/chat/completions", body, {
      authorization: `Bearer ${openaiKey ?? ""}`,
    })
    const raw = await readFile(cassettePath, "utf8")
    expect(raw).not.toContain(openaiKey)
    expect(recorded.replay.status).toBe(200)
    expect(JSON.parse(recorded.replay.text)).toEqual(JSON.parse(recorded.live.text))
  }, 60_000)

  it("records a streaming chat completion and replays the SSE bytes", async () => {
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-openai-sse-"))
    const cassettePath = join(dir, "openai-sse.cassette.json")
    const body = {
      model: openaiModel,
      messages: [{ role: "user", content: "Reply with the single word hi" }],
      max_tokens: 8,
      stream: true,
    }
    const recorded = await roundTrip(cassettePath, "/v1/chat/completions", body, {
      authorization: `Bearer ${openaiKey ?? ""}`,
    })
    expect(recorded.live.text).toContain("data:")
    expect(recorded.replay.text).toBe(recorded.live.text)
    expect(await readFile(cassettePath, "utf8")).not.toContain(openaiKey)
  }, 60_000)

  async function roundTrip(
    cassettePath: string,
    path: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<{ live: { status: number; text: string }; replay: { status: number; text: string } }> {
    const record = await startLlmProxy({
      mode: "record",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(record)
    const live = await post(record, path, body, headers)
    await record.close()
    const replayProxy = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(replayProxy)
    const replay = await post(replayProxy, path, body, headers)
    return { live, replay }
  }
})

describe.skipIf(anthropicKey === undefined || anthropicKey.length === 0)("live Anthropic", () => {
  let dir: string
  const open: LlmProxy[] = []

  afterEach(async () => {
    await Promise.all(open.splice(0).map((proxy) => proxy.close()))
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("records a message and replays it strictly", async () => {
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-anthropic-"))
    const cassettePath = join(dir, "anthropic.cassette.json")
    const record = await startLlmProxy({
      mode: "record",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(record)
    const body = {
      model: anthropicModel,
      max_tokens: 8,
      messages: [{ role: "user", content: "Reply with the single word hi" }],
    }
    const headers = { "x-api-key": anthropicKey ?? "", "anthropic-version": "2023-06-01" }
    const live = await post(record, "/v1/messages", body, headers)
    await record.close()
    expect(live.status).toBe(200)
    const replayProxy = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(replayProxy)
    const replay = await post(replayProxy, "/v1/messages", body, headers)
    expect(replay.status).toBe(200)
    expect(JSON.parse(replay.text)).toEqual(JSON.parse(live.text))
    expect(await readFile(cassettePath, "utf8")).not.toContain(anthropicKey)
  }, 60_000)

  it("records a streaming message and replays the SSE bytes", async () => {
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-anthropic-sse-"))
    const cassettePath = join(dir, "anthropic-sse.cassette.json")
    const record = await startLlmProxy({
      mode: "record",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(record)
    const body = {
      model: anthropicModel,
      max_tokens: 8,
      stream: true,
      messages: [{ role: "user", content: "Reply with the single word hi" }],
    }
    const headers = { "x-api-key": anthropicKey ?? "", "anthropic-version": "2023-06-01" }
    const live = await post(record, "/v1/messages", body, headers)
    await record.close()
    const replayProxy = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(replayProxy)
    const replay = await post(replayProxy, "/v1/messages", body, headers)
    expect(replay.text).toBe(live.text)
    expect(live.text).toContain("event:")
    expect(await readFile(cassettePath, "utf8")).not.toContain(anthropicKey)
  }, 60_000)
})

async function post(
  proxy: LlmProxy,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${proxy.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}
