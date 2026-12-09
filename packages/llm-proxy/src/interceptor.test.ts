import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readCassette } from "agent-cassette-core"
import { fetch as undiciFetch } from "undici"
import { afterEach, describe, expect, it } from "vitest"

import {
  createLlmDispatcher,
  createLlmSession,
  installLlmFetchInterceptor,
  installLlmPreloadFromEnv,
  llmPreloadEnv,
} from "./index.js"
import { startFakeLlm, type FakeLlm } from "./testing/fake-llm.js"

const OPENAI_KEY = "sk-testkeytestkeytestkey12"

const body = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Read notes.txt" }],
}

describe("in-process LLM interceptors", () => {
  let fake: FakeLlm
  let dir: string
  const restorers: Array<() => void> = []

  afterEach(async () => {
    for (const restore of restorers.splice(0)) {
      restore()
    }
    if (fake !== undefined) {
      await fake.close()
    }
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("records and replays through the global fetch interceptor", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-fetch-"))
    const cassettePath = join(dir, "fetch.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url, anthropic: fake.url },
    })
    const recording = installLlmFetchInterceptor(record)
    restorers.push(recording.restore)
    const live = await postChat()
    expect(live.id).toBe("chatcmpl-cassette")
    expect(fake.hits).toBe(1)
    recording.restore()
    await record.close()

    const replay = await createLlmSession({
      mode: "replay-strict",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    const playing = installLlmFetchInterceptor(replay)
    restorers.push(playing.restore)
    const hits = fake.hits
    const again = await postChat()
    expect(again).toEqual(live)
    expect(fake.hits).toBe(hits)
    const cassette = await readCassette(cassettePath)
    expect(cassette.interactions[0]?.session.id).toBe("llm:openai")
    expect(JSON.stringify(cassette)).not.toContain(OPENAI_KEY)
    await replay.close()
  })

  it("does not recurse when upstream fetch is already the interceptor", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-order-"))
    const cassettePath = join(dir, "order.cassette.json")
    const placeholder = await createLlmSession({
      mode: "record",
      cassettePath: join(dir, "unused.cassette.json"),
      upstreams: { openai: fake.url },
    })
    const wrapped = installLlmFetchInterceptor(placeholder)
    const session = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url },
      upstreamFetch: globalThis.fetch,
    })
    wrapped.restore()
    const installed = installLlmFetchInterceptor(session)
    restorers.push(installed.restore)
    const response = await postChat()
    expect(response.id).toBe("chatcmpl-cassette")
    expect(fake.hits).toBe(1)
    await session.close()
    await placeholder.close()
    expect((await readCassette(cassettePath)).interactions).toHaveLength(1)
    expect((await readCassette(join(dir, "unused.cassette.json"))).interactions).toHaveLength(0)
  })

  it("records and replays through an undici dispatcher and passes other URLs through", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-undici-"))
    const cassettePath = join(dir, "undici.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    const dispatcher = createLlmDispatcher(record)
    const live = await undiciFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      dispatcher,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify({ ...body, stream: true }),
    })
    const liveText = await live.text()
    expect(live.status).toBe(200)
    expect(liveText).toContain("data: [DONE]")
    expect(liveText).toContain(String.raw`"arguments":""`)
    const health = await undiciFetch(`${fake.url}/health`, { dispatcher })
    expect(await health.text()).toBe("ok")
    await dispatcher.close()
    await record.close()

    const cassette = await readCassette(cassettePath)
    expect(cassette.interactions).toHaveLength(1)
    expect(JSON.stringify(cassette)).not.toContain(OPENAI_KEY)
    const replay = await createLlmSession({ mode: "replay-strict", cassettePath, upstreams: { openai: fake.url } })
    const replayDispatcher = createLlmDispatcher(replay)
    const hits = fake.hits
    const again = await undiciFetch("https://api.openai.com/v1/responses", {
      method: "POST",
      dispatcher: replayDispatcher,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).catch((err: unknown) => err)
    expect(again).toBeInstanceOf(Error)
    const matched = await undiciFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      dispatcher: replayDispatcher,
      headers: { "content-type": "application/json", authorization: "Bearer replaced-key-value" },
      body: JSON.stringify({ ...body, stream: true }),
    })
    expect(await matched.text()).toBe(liveText)
    expect(fake.hits).toBe(hits)
    await replayDispatcher.close()
    await replay.close()
  })

  it("installs from the preload environment the CLI passes to a child process", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-preload-"))
    const cassettePath = join(dir, "preload.cassette.json")
    const env = llmPreloadEnv({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url, anthropic: fake.url },
      name: "preload-run",
    })
    expect(env.CASSETTE_MODE).toBe("record")
    expect(env.CASSETTE_UPSTREAM_OPENAI).toBe(fake.url)
    const installed = await installLlmPreloadFromEnv(env)
    restorers.push(installed.interceptor.restore)
    const response = await postChat()
    expect(response.id).toBe("chatcmpl-cassette")
    await installed.session.close()
    const cassette = await readCassette(cassettePath)
    expect(cassette.name).toBe("preload-run")
    expect(cassette.interactions).toHaveLength(1)
  })
})

async function postChat(): Promise<{ id: string }> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${OPENAI_KEY}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(`unexpected ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as { id: string }
}
