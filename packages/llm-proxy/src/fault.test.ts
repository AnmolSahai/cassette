import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createLlmSession } from "./index.js"
import { startFakeLlm, type FakeLlm } from "./testing/fake-llm.js"

describe("llm faults", () => {
  let fake: FakeLlm | undefined
  let dir: string | undefined

  afterEach(async () => {
    await fake?.close()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("returns 529 overloaded, then a recovery response for the next call", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-fault-"))
    const cassettePath = join(dir, "llm.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    await record.dispatch(call("hi"))
    await record.close()

    let open = false
    const replay = await createLlmSession({
      mode: "replay-strict",
      cassettePath,
      faults: [{ action: "error", status: 529, errorType: "overloaded", occurrence: 1 }],
      recovery: {
        active: () => open,
        activate: () => {
          open = true
        },
      },
    })
    const faulted = await replay.dispatch(call("hi"))
    expect(faulted.status).toBe(529)
    expect(await readStream(faulted.body)).toContain("overloaded_error")
    expect(open).toBe(true)

    const extra = await replay.dispatch(call("retry"))
    expect(extra.status).toBe(200)
    expect(await readStream(extra.body)).toContain("cassette fault recovery")
    expect(replay.getFaults()).toEqual([
      { scope: "llm", name: "llm", occurrence: 1, action: "error", detail: "529 overloaded" },
    ])
    await replay.close()
    expect(fake.hits).toBe(1)
  })

  it("returns a 429 rate limit", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-limit-"))
    const cassettePath = join(dir, "llm.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    await record.dispatch(call("hi"))
    await record.close()
    const replay = await createLlmSession({
      mode: "replay-strict",
      cassettePath,
      faults: [{ action: "ratelimit" }],
    })
    const limited = await replay.dispatch(call("hi"))
    expect(limited.status).toBe(429)
    expect(limited.headers["retry-after"]).toBe("1")
    const body = JSON.parse(await readStream(limited.body)) as {
      type?: string
      error: { type: string; message: string; code?: string; param?: null }
    }
    expect(body.type).toBeUndefined()
    expect(body.error).toEqual({
      message: "Rate limit exceeded",
      type: "rate_limit_error",
      param: null,
      code: "rate_limit_exceeded",
    })
    await replay.close()
  })

  it("keeps the Anthropic error envelope for an Anthropic session", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-anthropic-fault-"))
    const cassettePath = join(dir, "llm.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { anthropic: fake.url },
    })
    await record.dispatch(anthropicCall())
    await record.close()
    const replay = await createLlmSession({
      mode: "replay-strict",
      cassettePath,
      faults: [{ action: "ratelimit" }],
    })
    const limited = await replay.dispatch(anthropicCall())
    const body = JSON.parse(await readStream(limited.body)) as { type: string; error: { type: string } }
    expect(body.type).toBe("error")
    expect(body.error.type).toBe("rate_limit_error")
    await replay.close()
  })
})

function anthropicCall() {
  return {
    method: "POST",
    url: "https://api.anthropic.com/v1/messages",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-3-5-haiku-latest", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
  }
}

function call(content: string) {
  return {
    method: "POST",
    url: "https://api.openai.com/v1/chat/completions",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content }] }),
  }
}

async function readStream(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const next = await reader.read()
    if (next.done) {
      break
    }
    chunks.push(next.value)
  }
  return Buffer.concat(chunks).toString("utf8")
}
