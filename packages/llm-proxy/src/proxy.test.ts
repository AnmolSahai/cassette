import { createServer, type Server } from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brotliCompressSync, gzipSync } from "node:zlib"

import { CassetteIntegrityError, CassetteMismatchError, readCassette, type LlmInteraction } from "agent-cassette-core"
import { afterEach, describe, expect, it } from "vitest"

import { maybeDecompress } from "./body.js"
import { createLlmSession, installLlmFetchInterceptor, startLlmProxy, type LlmProxy } from "./index.js"
import { splitSseEvents } from "./sse.js"
import { startFakeLlm, type FakeLlm } from "./testing/fake-llm.js"

const OPENAI_KEY = "sk-testkeytestkeytestkey12"
const ANTHROPIC_KEY = "sk-ant-api03-secretvalue123456"
const FIELD_SECRET = "super-secret-value"

const chatBody = {
  model: "gpt-4o-mini",
  messages: [
    { role: "user", content: "Read notes.txt" },
    {
      role: "assistant",
      tool_calls: [
        {
          id: "call_read",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"notes.txt"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_read", content: "hello" },
  ],
}

const anthropicBody = {
  model: "claude-3-5-haiku-latest",
  max_tokens: 32,
  messages: [{ role: "user", content: "Read notes.txt" }],
}

const responsesBody = {
  model: "gpt-4o-mini",
  input: "Read notes.txt",
}

interface HttpResult {
  status: number
  contentType: string | null
  requestId: string | null
  text: string
}

describe("llm proxy record and replay", () => {
  let fake: FakeLlm
  let dir: string
  const open: LlmProxy[] = []

  afterEach(async () => {
    await Promise.all(open.splice(0).map((proxy) => proxy.close()))
    if (fake !== undefined) {
      await fake.close()
    }
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("records OpenAI and Anthropic calls and replays them strictly", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "agent.cassette.json")
    const proxy = await listen(cassettePath, "record")
    const openaiHeaders = { authorization: `Bearer ${OPENAI_KEY}` }
    const anthropicHeaders = {
      "x-api-key": ANTHROPIC_KEY,
      "anthropic-version": "2023-06-01",
    }

    const recorded = {
      chat: await post(proxy, "/v1/chat/completions", chatBody, openaiHeaders),
      chatStream: await post(proxy, "/v1/chat/completions", { ...chatBody, stream: true }, openaiHeaders),
      responses: await post(proxy, "/v1/responses", responsesBody, openaiHeaders),
      responsesStream: await post(proxy, "/v1/responses", { ...responsesBody, stream: true }, openaiHeaders),
      message: await post(proxy, "/v1/messages", anthropicBody, anthropicHeaders),
      messageStream: await post(proxy, "/v1/messages", { ...anthropicBody, stream: true }, anthropicHeaders),
    }
    expect(fake.hits).toBe(6)
    await proxy.close()

    const raw = await readFile(cassettePath, "utf8")
    expect(raw).not.toContain(OPENAI_KEY)
    expect(raw).not.toContain(ANTHROPIC_KEY)
    expect(raw).not.toContain("Bearer ")
    expect(raw).not.toMatch(/"arguments"\s*:\s*\{/)

    const cassette = await readCassette(cassettePath)
    expect(cassette.name).toBe("agent")
    expect(cassette.interactions).toHaveLength(6)
    const sessions = cassette.interactions.map((interaction) => interaction.session.id)
    expect(sessions).toEqual(["llm:openai", "llm:openai", "llm:openai", "llm:openai", "llm:anthropic", "llm:anthropic"])

    const chat = llmAt(cassette.interactions, 0)
    expect(chat.request.url).toBe("https://api.openai.com/v1/chat/completions")
    expect(chat.request.headers.authorization).toBe("[REDACTED]")
    expect(chat.redactions).toContainEqual({
      path: "request.headers.authorization",
      redactor: "sensitive-headers",
    })
    const requestMessages = (chat.request.body as { messages: Array<{ tool_calls?: Array<{ function: { arguments: unknown } }> }> }).messages
    expect(requestMessages[1]?.tool_calls?.[0]?.function.arguments).toBe('{"path":"notes.txt"}')
    const responseCalls = (
      chat.response?.body as {
        choices: Array<{ message: { tool_calls: Array<{ function: { arguments: unknown } }> } }>
      }
    ).choices[0]?.message.tool_calls
    expect(responseCalls?.[0]?.function.arguments).toBe('{"path":"notes.txt"}')

    const chatStream = llmAt(cassette.interactions, 1)
    expect(typeof chatStream.response?.body).toBe("string")
    expect(chatStream.response?.body).toContain(String.raw`"arguments":"{\"path\":"`)
    expect(chatStream.response?.body).toContain(String.raw`"arguments":"\"notes.txt\"}"`)
    expect(chatStream.timing.streamChunkOffsetsMs).toHaveLength(splitSseEvents(String(chatStream.response?.body)).length)

    const responses = llmAt(cassette.interactions, 2)
    const output = (responses.response?.body as { output: Array<{ arguments: unknown }> }).output[0]
    expect(output?.arguments).toBe('{"path":"notes.txt"}')

    const message = llmAt(cassette.interactions, 4)
    expect(message.request.headers["x-api-key"]).toBe("[REDACTED]")
    expect(message.redactions).toContainEqual({
      path: "request.headers.x-api-key",
      redactor: "sensitive-headers",
    })
    const content = (message.response?.body as { content: Array<{ input: unknown }> }).content[0]
    expect(content?.input).toEqual({ path: "notes.txt" })

    const messageStream = llmAt(cassette.interactions, 5)
    expect(String(messageStream.response?.body)).toContain(String.raw`"partial_json":"{\"path\":"`)
    expect(String(messageStream.response?.body)).toContain(String.raw`"partial_json":"\"notes.txt\"}"`)
    assertSseJson(String(messageStream.response?.body))
    assertSseJson(String(chatStream.response?.body))

    const forwarded = fake.requests.find((request) => request.url.startsWith("/v1/chat/completions"))
    expect(forwarded?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`)

    const hitsAfterRecord = fake.hits
    const replay = await listen(cassettePath, "replay-strict")
    const again = {
      chat: await post(replay, "/v1/chat/completions", chatBody, { authorization: "Bearer sk-differentkeydifferent12" }),
      chatStream: await post(replay, "/v1/chat/completions", { ...chatBody, stream: true }, openaiHeaders),
      responses: await post(replay, "/v1/responses", responsesBody, openaiHeaders),
      responsesStream: await post(replay, "/v1/responses", { ...responsesBody, stream: true }, openaiHeaders),
      message: await post(replay, "/v1/messages", anthropicBody, anthropicHeaders),
      messageStream: await post(replay, "/v1/messages", { ...anthropicBody, stream: true }, anthropicHeaders),
    }
    expect(fake.hits).toBe(hitsAfterRecord)
    expectJsonEqual(again.chat, recorded.chat)
    expect(again.chatStream).toEqual(recorded.chatStream)
    expectJsonEqual(again.responses, recorded.responses)
    expect(again.responsesStream).toEqual(recorded.responsesStream)
    expectJsonEqual(again.message, recorded.message)
    expect(again.messageStream).toEqual(recorded.messageStream)
    expect(again.chat.requestId).toBe("req_cassette")
  })

  it("replays a proxy recording through the fetch interceptor", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "cross.cassette.json")
    const proxy = await listen(cassettePath, "record")
    const recorded = await post(proxy, "/v1/chat/completions", chat("cross"))
    await proxy.close()
    const hits = fake.hits
    const session = await createLlmSession({
      mode: "replay-strict",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    const installed = installLlmFetchInterceptor(session)
    try {
      const response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(chat("cross")),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(JSON.parse(recorded.text))
      expect(fake.hits).toBe(hits)
    } finally {
      installed.restore()
      await session.close()
    }
  })

  it("fails loudly on strict divergence and does not consume the frame", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "diverge.cassette.json")
    const record = await listen(cassettePath, "record")
    await post(record, "/v1/chat/completions", chat("one"))
    await post(record, "/v1/chat/completions", chat("two"))
    await record.close()

    const replay = await listen(cassettePath, "replay-strict")
    expect((await post(replay, "/v1/chat/completions", chat("two"))).status).toBe(200)
    const diverged = await post(replay, "/v1/chat/completions", chat("missing"))
    expect(diverged.status).toBe(409)
    const error = JSON.parse(diverged.text) as { error: { reason: string; message: string } }
    expect(error.error.reason).toBe("diverged")
    expect(error.error.message).toContain("llm:openai")
    expect(error.error.message).toContain("Strict replay diverged")
    expect(error.error.message).toContain("Closest candidate")
    expect(error.error.message).toContain("body.messages.0.content")
    expect(error.error.message).toContain("missing")

    expect((await post(replay, "/v1/chat/completions", chat("one"))).status).toBe(200)
    const extra = await post(replay, "/v1/chat/completions", chat("one"))
    expect(extra.status).toBe(409)
    expect((JSON.parse(extra.text) as { error: { reason: string } }).error.reason).toBe("exhausted")
  })

  it("distinguishes repeated identical calls by occurrence", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "repeat.cassette.json")
    const record = await listen(cassettePath, "record")
    const body = chat("same")
    await post(record, "/v1/chat/completions", body)
    await post(record, "/v1/chat/completions", body)
    await record.close()

    const cassette = await readCassette(cassettePath)
    const [first, second] = cassette.interactions
    expect(first?.match.occurrence).toBe(0)
    expect(second?.match.occurrence).toBe(1)
    expect(first?.match.inputHash).toBe(second?.match.inputHash)
    expect(first?.match.sequence).toBe(0)
    expect(second?.match.sequence).toBe(1)
    if (first !== undefined && second !== undefined) {
      const overlaps =
        first.timing.offsetMs < second.timing.offsetMs + second.timing.durationMs &&
        second.timing.offsetMs < first.timing.offsetMs + first.timing.durationMs
      if (overlaps) {
        expect(second.match.chainHash).toBe(first.match.chainHash)
      } else {
        expect(second.match.chainHash).not.toBe(first.match.chainHash)
      }
    }

    const replay = await listen(cassettePath, "replay-strict")
    expect((await post(replay, "/v1/chat/completions", body)).status).toBe(200)
    expect((await post(replay, "/v1/chat/completions", body)).status).toBe(200)
    expect((await post(replay, "/v1/chat/completions", body)).status).toBe(409)
  })

  it("refuses a cassette that fails integrity before serving", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "tamper.cassette.json")
    const record = await listen(cassettePath, "record")
    await post(record, "/v1/chat/completions", chat("notes"))
    await record.close()
    const raw = await readFile(cassettePath, "utf8")
    await writeFile(cassettePath, raw.replace("gpt-4o-mini", "gpt-4o-huge"))

    await expect(
      createLlmSession({
        mode: "replay-strict",
        cassettePath,
        upstreams: { openai: fake.url, anthropic: fake.url },
      }),
    ).rejects.toBeInstanceOf(CassetteIntegrityError)
  })

  it("sends hybrid LLM calls live and can record them to a separate cassette", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "source.cassette.json")
    const record = await listen(cassettePath, "record")
    const recorded = await post(record, "/v1/chat/completions", chat("hybrid"))
    await record.close()
    const sourceBytes = await readFile(cassettePath)
    fake.setVariant("live")

    const recordTo = join(dir, "live.cassette.json")
    const hybrid = await startLlmProxy({
      mode: "replay-hybrid",
      cassettePath,
      recordTo,
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { openai: fake.url, anthropic: fake.url },
    })
    open.push(hybrid)
    const live = await post(hybrid, "/v1/chat/completions", chat("hybrid"))
    const unseen = await post(hybrid, "/v1/messages", anthropicBody, { "x-api-key": ANTHROPIC_KEY })
    await hybrid.close()

    expect(JSON.parse(recorded.text).id).toBe("chatcmpl-cassette")
    expect(JSON.parse(live.text).id).toBe("chatcmpl-live")
    expect(unseen.status).toBe(200)
    expect(await readFile(cassettePath)).toEqual(sourceBytes)
    const diff = await readCassette(recordTo)
    expect(diff.interactions).toHaveLength(2)
    const liveBody = llmAt(diff.interactions, 0).response?.body as { id: string }
    expect(liveBody.id).toBe("chatcmpl-live")
    expect(llmAt(diff.interactions, 1).session.id).toBe("llm:anthropic")
  })

  it("records upstream failures and replays them without calling the network", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "errors.cassette.json")
    const refused = await createLlmSession({
      mode: "record",
      cassettePath,
      timeoutMs: 1000,
      upstreams: { openai: "http://127.0.0.1:1" },
    })
    const transport = await refused.dispatch({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "content-type": "application/json", authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify(chat("down")),
    })
    expect(transport.status).toBe(502)
    expect(JSON.parse(await readStream(transport.body)).error.type).toBe("transport")
    await refused.close()
    const stored = llmAt((await readCassette(cassettePath)).interactions, 0)
    expect(stored.error?.type).toBe("transport")
    expect(JSON.stringify(stored)).not.toContain(OPENAI_KEY)

    const replay = await createLlmSession({ mode: "replay-strict", cassettePath })
    const again = await replay.dispatch({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chat("down")),
    })
    expect(again.status).toBe(502)
    expect(JSON.parse(await readStream(again.body)).error.type).toBe("transport")
    await replay.close()
  })

  it("records a timeout and an upstream HTTP error", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "status.cassette.json")
    const proxy = await listen(cassettePath, "record", { timeoutMs: 50 })
    const timed = await post(proxy, "/v1/chat/completions", { ...chat("slow"), model: "slow" })
    expect(timed.status).toBe(504)
    expect(JSON.parse(timed.text).error.type).toBe("timeout")
    const denied = await post(proxy, "/v1/chat/completions", { ...chat("nope"), model: "unauthorized" })
    expect(denied.status).toBe(401)
    await proxy.close()

    const cassette = await readCassette(cassettePath)
    expect(llmAt(cassette.interactions, 0).error?.type).toBe("timeout")
    expect(llmAt(cassette.interactions, 1).response?.status).toBe(401)

    const replay = await listen(cassettePath, "replay-strict", { timeoutMs: 50 })
    const hits = fake.hits
    expect((await post(replay, "/v1/chat/completions", { ...chat("slow"), model: "slow" })).status).toBe(504)
    expect((await post(replay, "/v1/chat/completions", { ...chat("nope"), model: "unauthorized" })).status).toBe(401)
    expect(fake.hits).toBe(hits)
  })

  it("replays SSE chunk offsets when timing is preserved", async () => {
    fake = await startFakeLlm({ chunkDelayMs: 40 })
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "timing.cassette.json")
    const record = await listen(cassettePath, "record")
    await post(record, "/v1/chat/completions", { ...chat("stream"), stream: true })
    await record.close()
    const offsets = llmAt((await readCassette(cassettePath)).interactions, 0).timing.streamChunkOffsetsMs ?? []
    expect(offsets.length).toBeGreaterThan(1)
    const last = offsets[offsets.length - 1] ?? 0
    expect(last).toBeGreaterThanOrEqual(100)
    for (let index = 1; index < offsets.length; index += 1) {
      expect(offsets[index]).toBeGreaterThanOrEqual(offsets[index - 1] ?? 0)
    }

    const replay = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      preserveTiming: true,
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { openai: fake.url },
    })
    open.push(replay)
    const started = performance.now()
    const response = await fetch(`${replay.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...chat("stream"), stream: true }),
    })
    const text = await response.text()
    const elapsed = performance.now() - started
    expect(response.status).toBe(200)
    expect(text).toContain("data: [DONE]")
    expect(elapsed).toBeGreaterThanOrEqual(last * 0.5)
  })

  it("redacts secrets in headers and bodies and still matches on replay", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "secrets.cassette.json")
    const proxy = await listen(cassettePath, "record")
    const body = {
      ...chat(`please hide ${OPENAI_KEY}`),
      api_key: FIELD_SECRET,
    }
    const recorded = await post(proxy, "/v1/chat/completions", body, { authorization: `Bearer ${OPENAI_KEY}` })
    await proxy.close()
    const raw = await readFile(cassettePath, "utf8")
    expect(raw).not.toContain(OPENAI_KEY)
    expect(raw).not.toContain(FIELD_SECRET)
    const interaction = llmAt((await readCassette(cassettePath)).interactions, 0)
    expect(interaction.redactions).toContainEqual({ path: "request.body.api_key", redactor: "sensitive-keys" })
    expect(JSON.stringify(interaction.request.body)).toContain("[REDACTED]")

    const replay = await listen(cassettePath, "replay-strict")
    const again = await post(replay, "/v1/chat/completions", body, { authorization: `Bearer ${OPENAI_KEY}` })
    expectJsonEqual(again, recorded)
  })

  it("rejects unknown paths and answers health checks without recording", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "health.cassette.json")
    const proxy = await listen(cassettePath, "record")
    const health = await fetch(`${proxy.url}/healthz`)
    expect(await health.json()).toEqual({ ok: true })
    const missing = await fetch(`${proxy.url}/v1/models`, { method: "POST" })
    expect(missing.status).toBe(404)
    await proxy.close()
    const cassette = await readCassette(cassettePath)
    expect(cassette.interactions).toHaveLength(0)
  })

  it("redacts OpenAI organization and project headers and keeps request ids", async () => {
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "openai-headers.cassette.json")
    const org = "org-cassette-secret"
    const project = "proj_cassette_secret"
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreamFetch: async () =>
        new Response(JSON.stringify({ id: "chatcmpl_headers", choices: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req_keep",
            "openai-request-id": "req_keep_openai",
            "openai-organization": org,
            "openai-project": project,
          },
        }),
    })
    const live = await record.dispatch({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${OPENAI_KEY}`,
        "openai-organization": org,
        "openai-project": project,
        "x-request-id": "req_client",
      },
      body: JSON.stringify(chat("hi")),
    })
    const liveHeaders = new Headers(live.headers)
    expect(liveHeaders.get("openai-organization")).toBe(org)
    expect(liveHeaders.get("x-request-id")).toBe("req_keep")
    await readStream(live.body)
    await record.close()

    const raw = await readFile(cassettePath, "utf8")
    expect(raw).not.toContain(org)
    expect(raw).not.toContain(project)
    expect(raw).not.toContain(OPENAI_KEY)
    expect(raw).toContain("req_keep")
    expect(raw).toContain("req_keep_openai")
    expect(raw).toContain("req_client")
    const interaction = llmAt((await readCassette(cassettePath)).interactions, 0)
    expect(interaction.request.headers["openai-organization"]).toBe("[REDACTED]")
    expect(interaction.request.headers["openai-project"]).toBe("[REDACTED]")
    expect(interaction.response?.headers["openai-organization"]).toBe("[REDACTED]")
    expect(interaction.response?.headers["x-request-id"]).toBe("req_keep")
    expect(interaction.response?.headers["openai-request-id"]).toBe("req_keep_openai")

    const replay = await createLlmSession({ mode: "replay-strict", cassettePath })
    const again = await replay.dispatch({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "content-type": "application/json", authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify(chat("hi")),
    })
    const replayHeaders = new Headers(again.headers)
    expect(replayHeaders.get("x-request-id")).toBe("req_keep")
    expect(replayHeaders.get("openai-request-id")).toBe("req_keep_openai")
    expect(replayHeaders.get("openai-organization")).toBe("[REDACTED]")
    await readStream(again.body)
    await replay.close()
  })

  it("decodes gzip SSE, keeps [DONE] and response.completed, and replays those bytes", async () => {
    const payload = [
      "event: response.completed",
      'data: {"type":"response.completed","response":{"id":"resp_gz","usage":{"input_tokens":3,"output_tokens":1}}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n")
    const seen: string[] = []
    const upstream = await startGzipServer(payload, seen)
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "gzip.cassette.json")
    const record = await startLlmProxy({
      mode: "record",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { openai: upstream.url },
    })
    open.push(record)
    const live = await fetch(`${record.url}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        "accept-encoding": "gzip-test-marker",
        authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify({ model: "gpt-4o-mini", input: "hi", stream: true }),
    })
    const liveText = await live.text()
    expect(live.status).toBe(200)
    expect(liveText).toBe(payload)
    expect(live.headers.get("content-encoding")).toBeNull()
    expect(live.headers.get("x-request-id")).toBe("req_gzip")
    expect(seen).toHaveLength(1)
    expect(seen[0]).not.toContain("gzip-test-marker")
    await record.close()

    const stored = String(llmAt((await readCassette(cassettePath)).interactions, 0).response?.body)
    expect(stored).toBe(payload)
    expect(stored).toContain("response.completed")
    expect(stored).toContain("data: [DONE]")
    expect(splitSseEvents(stored).join("")).toBe(payload)

    const replay = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { openai: upstream.url },
    })
    open.push(replay)
    const again = await fetch(`${replay.url}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${OPENAI_KEY}`,
      },
      body: JSON.stringify({ model: "gpt-4o-mini", input: "hi", stream: true }),
    })
    expect(await again.text()).toBe(payload)
    expect(again.headers.get("x-request-id")).toBe("req_gzip")
    expect(seen).toHaveLength(1)
    await upstream.close()
  })

  it("throws CassetteMismatchError from the programmatic session", async () => {
    fake = await startFakeLlm()
    dir = await mkdtemp(join(tmpdir(), "cassette-llm-"))
    const cassettePath = join(dir, "program.cassette.json")
    const record = await createLlmSession({
      mode: "record",
      cassettePath,
      upstreams: { openai: fake.url },
    })
    await record.dispatch(call(chat("alpha")))
    await record.close()
    const replay = await createLlmSession({ mode: "replay-strict", cassettePath, upstreams: { openai: fake.url } })
    await expect(replay.dispatch(call(chat("beta")))).rejects.toBeInstanceOf(CassetteMismatchError)
    await replay.close()
  })

  async function listen(
    cassettePath: string,
    mode: "record" | "replay-strict",
    extra: { timeoutMs?: number } = {},
  ): Promise<LlmProxy> {
    const proxy = await startLlmProxy({
      mode,
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
      upstreams: { openai: fake.url, anthropic: fake.url },
      ...extra,
    })
    open.push(proxy)
    return proxy
  }
})

function chat(content: string): { model: string; messages: Array<{ role: string; content: string }> } {
  return { model: "gpt-4o-mini", messages: [{ role: "user", content }] }
}

function call(body: unknown) {
  return {
    method: "POST",
    url: "https://api.openai.com/v1/chat/completions",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }
}

async function post(
  proxy: LlmProxy,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const response = await fetch(`${proxy.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    requestId: response.headers.get("x-request-id"),
    text: await response.text(),
  }
}

function expectJsonEqual(actual: HttpResult, expected: HttpResult): void {
  expect(actual.status).toBe(expected.status)
  expect(actual.contentType).toBe(expected.contentType)
  expect(actual.requestId).toBe(expected.requestId)
  expect(JSON.parse(actual.text)).toEqual(JSON.parse(expected.text))
}

function llmAt(interactions: readonly { kind: string }[], index: number): LlmInteraction {
  const interaction = interactions[index]
  if (interaction === undefined || interaction.kind !== "llm") {
    throw new Error(`expected an llm interaction at ${index}`)
  }
  return interaction as LlmInteraction
}

function assertSseJson(payload: string): void {
  for (const event of splitSseEvents(payload)) {
    for (const line of event.split(/\r?\n/)) {
      if (!line.startsWith("data:")) {
        continue
      }
      const data = line.slice("data:".length).trim()
      if (data === "[DONE]") {
        continue
      }
      const parsed = JSON.parse(data) as {
        choices?: Array<{ delta?: { tool_calls?: Array<{ function?: { arguments?: unknown } }> } }>
        delta?: unknown
        arguments?: unknown
        item?: { arguments?: unknown }
      }
      for (const choice of parsed.choices ?? []) {
        for (const toolCall of choice.delta?.tool_calls ?? []) {
          if (toolCall.function?.arguments !== undefined) {
            expect(typeof toolCall.function.arguments).toBe("string")
          }
        }
      }
      if (parsed.arguments !== undefined) {
        expect(typeof parsed.arguments).toBe("string")
      }
      if (parsed.item?.arguments !== undefined) {
        expect(typeof parsed.item.arguments).toBe("string")
      }
      const delta = parsed.delta
      if (typeof delta === "object" && delta !== null && "partial_json" in delta) {
        expect(typeof delta.partial_json).toBe("string")
      }
    }
  }
}

function startGzipServer(payload: string, seen: string[]): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    seen.push(String(request.headers["accept-encoding"] ?? ""))
    const body = gzipSync(Buffer.from(payload))
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "content-encoding": "gzip",
      "x-request-id": "req_gzip",
    })
    response.end(body)
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        reject(new Error("gzip server did not bind"))
        return
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => {
              if (err !== undefined) {
                fail(err)
                return
              }
              done()
            })
          }),
      })
    })
  })
}

describe("compressed LLM bodies", () => {
  it("gunzips even when the first chunk is a single byte, and ignores a stale gzip header", async () => {
    const text = 'event: response.completed\ndata: {"type":"response.completed"}\n\ndata: [DONE]\n\n'
    const gzip = gzipSync(Buffer.from(text))
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(gzip.subarray(0, 1))
        controller.enqueue(gzip.subarray(1))
        controller.close()
      },
    })
    expect(await readStream(maybeDecompress(split, "gzip"))).toBe(text)

    const plain = Buffer.from('{"ok":true}')
    const stale = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(plain)
        controller.close()
      },
    })
    expect(await readStream(maybeDecompress(stale, "gzip"))).toBe('{"ok":true}')
  })

  it("inflates brotli and keeps a body fetch already decoded", async () => {
    const text = '{"ok":true}'
    const compressed = brotliCompressSync(Buffer.from(text))
    const encoded = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(compressed)
        controller.close()
      },
    })
    expect(await readStream(maybeDecompress(encoded, "br"))).toBe(text)

    const already = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(text))
        controller.close()
      },
    })
    expect(await readStream(maybeDecompress(already, "br"))).toBe(text)
  })
})

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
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
