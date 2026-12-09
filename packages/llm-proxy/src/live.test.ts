import { spawn } from "node:child_process"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { createOpenAI } from "@ai-sdk/openai"
import { readCassette } from "agent-cassette-core"
import { generateText } from "ai"
import OpenAI from "openai"
import { afterAll, afterEach, describe, expect, it } from "vitest"

import { createLlmSession, installLlmFetchInterceptor, startLlmProxy, type LlmProxy } from "./index.js"

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url))
const openaiKey = process.env.OPENAI_API_KEY
const anthropicKey = process.env.ANTHROPIC_API_KEY
const openaiModel = process.env.OPENAI_MODEL ?? "gpt-4o-mini"
const anthropicModel = process.env.ANTHROPIC_MODEL ?? "claude-3-5-haiku-latest"

const spend = { input: 0, output: 0 }

const PRICES: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
}

describe.skipIf(openaiKey === undefined || openaiKey.length === 0)("live OpenAI", () => {
  let dir: string
  const open: LlmProxy[] = []

  afterEach(async () => {
    await Promise.all(open.splice(0).map((proxy) => proxy.close()))
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    const usd = estimatedUsd()
    console.log(
      `openai live model ${openaiModel} tokens in ${spend.input} out ${spend.output} est $${usd.toFixed(6)}`,
    )
    if (usd > 0.4) {
      throw new Error(`OpenAI live spend $${usd.toFixed(4)} exceeded $0.40`)
    }
  })

  it("records a chat completion through the SDK and replays it", async () => {
    await guard(async () => {
      const recorded = await throughProxy("chat", (client) => chatText(client, false))
      expect(recorded.replay.text).toBe(recorded.live.text)
      expect(recorded.live.requestId).toEqual(expect.any(String))
      expect(recorded.replay.requestId).toBe(recorded.live.requestId)
      expect(recorded.live.input).toBeGreaterThan(0)
      expect(recorded.live.output).toBeGreaterThan(0)
      expect(recorded.cassette).toContain('"prompt_tokens"')
      noteUsage(recorded.live.input, recorded.live.output)
    })
  }, 90_000)

  it("records a streaming chat completion and replays the SSE bytes", async () => {
    await guard(async () => {
      const { cassettePath, live } = await recordStream("chat-sse", (client) => chatText(client, true))
      const stored = await storedStream(cassettePath)
      expect(stored).toContain("data:")
      expect(stored).toContain("data: [DONE]")
      const bytes = await replayBytes(cassettePath, (client) =>
        client.chat.completions.create({
          ...chatRequest(),
          stream: true,
          stream_options: { include_usage: true },
        }),
      )
      expect(bytes).toBe(stored)
      const replay = await replayParsed(cassettePath, (client) => chatText(client, true))
      expect(replay.text).toBe(live.text)
      expect(replay.requestId).toBe(live.requestId)
      expect(live.input).toBeGreaterThan(0)
      noteUsage(live.input, live.output)
    })
  }, 90_000)

  it("records parallel tool calls and replays them", async () => {
    await guard(async () => {
      const recorded = await throughProxy("tools", async (client) => {
        const result = await client.chat.completions
          .create({
            model: openaiModel,
            messages: [
              {
                role: "user",
                content: "Call add with a=2 and b=3, and mul with a=4 and b=5, together in this one response. Do not write prose.",
              },
            ],
            tools: [addTool, mulTool],
            tool_choice: "required",
            parallel_tool_calls: true,
            max_completion_tokens: 80,
            temperature: 0,
            store: false,
          })
          .withResponse()
        return {
          text: toolSummary(result.data.choices[0]?.message.tool_calls),
          requestId: requestIdOf(result.response.headers),
          input: result.data.usage?.prompt_tokens ?? 0,
          output: result.data.usage?.completion_tokens ?? 0,
        }
      })
      expect(recorded.live.text).toContain("add:")
      expect(recorded.live.text).toContain("mul:")
      expect(recorded.replay.text).toBe(recorded.live.text)
      expect(recorded.replay.requestId).toBe(recorded.live.requestId)
      expect(recorded.cassette).toContain("parallel_tool_calls")
      const storedTools = JSON.parse(recorded.cassette) as {
        interactions: Array<{ request?: { body?: { parallel_tool_calls?: boolean } } }>
      }
      expect(storedTools.interactions.some((item) => item.request?.body?.parallel_tool_calls === true)).toBe(true)
      expect(recorded.live.input).toBeGreaterThan(0)
      noteUsage(recorded.live.input, recorded.live.output)
    })
  }, 90_000)

  it("records a responses call and replays it", async () => {
    await guard(async () => {
      const recorded = await throughProxy("responses", async (client) => {
        const result = await client.responses
          .create({
            model: openaiModel,
            input: "Reply with the single word hi",
            max_output_tokens: 16,
            temperature: 0,
            store: false,
          })
          .withResponse()
        return {
          text: result.data.output_text,
          requestId: requestIdOf(result.response.headers),
          input: result.data.usage?.input_tokens ?? 0,
          output: result.data.usage?.output_tokens ?? 0,
        }
      })
      expect(recorded.replay.text).toBe(recorded.live.text)
      expect(recorded.replay.requestId).toBe(recorded.live.requestId)
      expect(recorded.live.input).toBeGreaterThan(0)
      expect(recorded.cassette).toContain('"input_tokens"')
      noteUsage(recorded.live.input, recorded.live.output)
    })
  }, 90_000)

  it("records a responses stream, including response.completed, and replays the SSE bytes", async () => {
    await guard(async () => {
      const { cassettePath, live } = await recordStream("responses-sse", (client) => responseStream(client))
      const stored = await storedStream(cassettePath)
      expect(stored).toContain("response.completed")
      const bytes = await replayBytes(cassettePath, (client) =>
        client.responses.create({
          model: openaiModel,
          input: "Reply with the single word hi",
          max_output_tokens: 16,
          temperature: 0,
          store: false,
          stream: true,
        }),
      )
      expect(bytes).toBe(stored)
      const replay = await replayParsed(cassettePath, (client) => responseStream(client))
      expect(replay.types).toContain("response.completed")
      expect(replay.text).toBe(live.text)
      expect(replay.requestId).toBe(live.requestId)
      expect(live.input).toBeGreaterThan(0)
      noteUsage(live.input, live.output)
    })
  }, 90_000)

  it("records a responses function call and replays it", async () => {
    await guard(async () => {
      const recorded = await throughProxy("responses-tool", async (client) => {
        const result = await client.responses
          .create({
            model: openaiModel,
            input: "Call the echo tool with text hi. Do not answer in prose.",
            tools: [echoTool],
            tool_choice: "required",
            max_output_tokens: 64,
            temperature: 0,
            store: false,
          })
          .withResponse()
        const calls = result.data.output.filter((item) => item.type === "function_call")
        return {
          text: calls.map((item) => `${item.name}:${item.arguments}`).join("|"),
          requestId: requestIdOf(result.response.headers),
          input: result.data.usage?.input_tokens ?? 0,
          output: result.data.usage?.output_tokens ?? 0,
        }
      })
      expect(recorded.live.text).toContain("echo:")
      expect(recorded.replay.text).toBe(recorded.live.text)
      expect(recorded.replay.requestId).toBe(recorded.live.requestId)
      expect(recorded.live.input).toBeGreaterThan(0)
      noteUsage(recorded.live.input, recorded.live.output)
    })
  }, 90_000)

  it("records through the fetch interceptor and replays the SSE bytes", async () => {
    await guard(async () => {
      dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-intercept-"))
      const cassettePath = join(dir, "intercept.cassette.json")
      const session = await createLlmSession({ mode: "record", cassettePath })
      const interceptor = installLlmFetchInterceptor(session)
      let live: UsageText
      try {
        live = await chatText(sdk(), true)
      } finally {
        interceptor.restore()
        await session.close()
      }
      assertClean(await readFile(cassettePath, "utf8"))
      const stored = await storedStream(cassettePath)
      const replaySession = await createLlmSession({ mode: "replay-strict", cassettePath })
      const replayInterceptor = installLlmFetchInterceptor(replaySession)
      let bytes = ""
      try {
        const response = await sdk()
          .chat.completions.create({ ...chatRequest(), stream: true, stream_options: { include_usage: true } })
          .asResponse()
        bytes = await response.text()
      } finally {
        replayInterceptor.restore()
        await replaySession.close()
      }
      expect(bytes).toBe(stored)
      expect(bytes).toContain("data: [DONE]")
      expect(live.input).toBeGreaterThan(0)
      noteUsage(live.input, live.output)
    })
  }, 90_000)

  it("records through the CLI and strict-replays offline", async () => {
    await guard(async () => {
      const cli = join(repoRoot, "packages/cli/dist/bin.js")
      await access(cli)
      dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-cli-"))
      const cassettePath = join(dir, "cli.cassette.json")
      const agent = join(repoRoot, "packages/llm-proxy/src/testing/cli-chat.ts")
      const recorded = await runCli(["record", "--cassette", cassettePath, "--", process.execPath, "--import", "tsx", agent])
      expect(recorded.code, scrubText(recorded.stderr)).toBe(0)
      const answer = answerLine(recorded.stdout)
      expect(answer.startsWith("ANSWER ")).toBe(true)
      assertClean(await readFile(cassettePath, "utf8"))
      const replay = await runCli(["replay", "--cassette", cassettePath, "--", process.execPath, "--import", "tsx", agent])
      expect(replay.code, scrubText(replay.stderr)).toBe(0)
      expect(answerLine(replay.stdout)).toBe(answer)
      const tokens = tokenLine(recorded.stdout)
      expect(tokens.input).toBeGreaterThan(0)
      noteUsage(tokens.input, tokens.output)
    })
  }, 90_000)

  it("records a Vercel AI SDK chat completion and replays it", async () => {
    await guard(async () => {
      dir = await mkdtemp(join(tmpdir(), "cassette-llm-live-ai-"))
      const cassettePath = join(dir, "ai.cassette.json")
      const record = await startLlmProxy({
        mode: "record",
        cassettePath,
        listen: { host: "127.0.0.1", port: 0 },
      })
      open.push(record)
      const live = await aiText(`${record.url}/v1`)
      await record.close()
      assertClean(await readFile(cassettePath, "utf8"))
      const replayProxy = await startLlmProxy({
        mode: "replay-strict",
        cassettePath,
        listen: { host: "127.0.0.1", port: 0 },
      })
      open.push(replayProxy)
      const replay = await aiText(`${replayProxy.url}/v1`)
      expect(replay.text).toBe(live.text)
      expect(live.input).toBeGreaterThan(0)
      noteUsage(live.input, live.output)
    })
  }, 90_000)

  async function throughProxy(
    name: string,
    run: (client: OpenAI) => Promise<UsageText>,
  ): Promise<{ live: UsageText; replay: UsageText; cassette: string }> {
    const { proxy, cassettePath } = await openRecord(name)
    const live = await run(sdk(`${proxy.url}/v1`))
    await proxy.close()
    const cassette = await readFile(cassettePath, "utf8")
    assertClean(cassette)
    const replayProxy = await openReplay(cassettePath)
    const replay = await run(sdk(`${replayProxy.url}/v1`))
    return { live, replay, cassette }
  }

  async function recordStream(
    name: string,
    run: (client: OpenAI) => Promise<UsageText>,
  ): Promise<{ cassettePath: string; live: UsageText }> {
    const { proxy, cassettePath } = await openRecord(name)
    const live = await run(sdk(`${proxy.url}/v1`))
    await proxy.close()
    assertClean(await readFile(cassettePath, "utf8"))
    return { cassettePath, live }
  }

  async function replayBytes(
    cassettePath: string,
    create: (client: OpenAI) => { asResponse(): Promise<Response> },
  ): Promise<string> {
    const proxy = await openReplay(cassettePath)
    const response = await create(sdk(`${proxy.url}/v1`)).asResponse()
    return response.text()
  }

  async function replayParsed(cassettePath: string, run: (client: OpenAI) => Promise<UsageText>): Promise<UsageText> {
    const proxy = await openReplay(cassettePath)
    return run(sdk(`${proxy.url}/v1`))
  }

  async function openRecord(name: string): Promise<{ proxy: LlmProxy; cassettePath: string }> {
    dir = await mkdtemp(join(tmpdir(), `cassette-llm-live-${name}-`))
    const cassettePath = join(dir, `${name}.cassette.json`)
    const proxy = await startLlmProxy({
      mode: "record",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(proxy)
    return { proxy, cassettePath }
  }

  async function openReplay(cassettePath: string): Promise<LlmProxy> {
    const proxy = await startLlmProxy({
      mode: "replay-strict",
      cassettePath,
      listen: { host: "127.0.0.1", port: 0 },
    })
    open.push(proxy)
    return proxy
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

interface UsageText {
  text: string
  requestId: string | null
  input: number
  output: number
  types?: string[]
}

const addTool: OpenAI.Chat.ChatCompletionTool = {
  type: "function",
  function: {
    name: "add",
    description: "Add two integers",
    parameters: {
      type: "object",
      properties: { a: { type: "integer" }, b: { type: "integer" } },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
}

const mulTool: OpenAI.Chat.ChatCompletionTool = {
  type: "function",
  function: {
    name: "mul",
    description: "Multiply two integers",
    parameters: {
      type: "object",
      properties: { a: { type: "integer" }, b: { type: "integer" } },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
}

const echoTool: OpenAI.Responses.Tool = {
  type: "function",
  name: "echo",
  description: "Echo text",
  strict: true,
  parameters: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
}

function chatRequest(): OpenAI.Chat.ChatCompletionCreateParamsNonStreaming {
  return {
    model: openaiModel,
    messages: [{ role: "user", content: "Reply with the single word hi" }],
    max_completion_tokens: 8,
    temperature: 0,
    store: false,
  }
}

async function chatText(client: OpenAI, stream: boolean): Promise<UsageText> {
  if (!stream) {
    const result = await client.chat.completions.create(chatRequest()).withResponse()
    return {
      text: result.data.choices[0]?.message.content ?? "",
      requestId: requestIdOf(result.response.headers),
      input: result.data.usage?.prompt_tokens ?? 0,
      output: result.data.usage?.completion_tokens ?? 0,
    }
  }
  const result = await client.chat.completions
    .create({ ...chatRequest(), stream: true, stream_options: { include_usage: true } })
    .withResponse()
  let text = ""
  let input = 0
  let output = 0
  for await (const chunk of result.data) {
    text += chunk.choices[0]?.delta.content ?? ""
    if (chunk.usage !== undefined && chunk.usage !== null) {
      input = chunk.usage.prompt_tokens ?? input
      output = chunk.usage.completion_tokens ?? output
    }
  }
  return { text, requestId: requestIdOf(result.response.headers), input, output }
}

async function responseStream(client: OpenAI): Promise<UsageText> {
  const result = await client.responses
    .create({
      model: openaiModel,
      input: "Reply with the single word hi",
      max_output_tokens: 16,
      temperature: 0,
      store: false,
      stream: true,
    })
    .withResponse()
  const types: string[] = []
  let text = ""
  let input = 0
  let output = 0
  for await (const event of result.data) {
    types.push(event.type)
    if (event.type === "response.output_text.delta") {
      text += event.delta
    }
    if (event.type === "response.completed") {
      input = event.response.usage?.input_tokens ?? input
      output = event.response.usage?.output_tokens ?? output
    }
  }
  return { text, requestId: requestIdOf(result.response.headers), input, output, types }
}

async function aiText(baseURL: string): Promise<UsageText> {
  const provider = createOpenAI({
    apiKey: openaiKey ?? "",
    baseURL,
  })
  const result = await generateText({
    model: provider.chat(openaiModel),
    prompt: "Reply with the single word hi",
    maxOutputTokens: 16,
    temperature: 0,
    maxRetries: 0,
  })
  return {
    text: result.text,
    requestId: null,
    input: result.totalUsage.inputTokens ?? 0,
    output: result.totalUsage.outputTokens ?? 0,
  }
}

function sdk(baseURL?: string): OpenAI {
  return new OpenAI({
    apiKey: openaiKey,
    maxRetries: 0,
    timeout: 30_000,
    ...(baseURL !== undefined ? { baseURL } : {}),
    fetch: (input, init) => globalThis.fetch(input, init),
  })
}

function toolSummary(calls: OpenAI.Chat.ChatCompletionMessage["tool_calls"] | undefined): string {
  return (calls ?? [])
    .map((call) => (call.type === "function" ? `${call.function.name}:${call.function.arguments}` : call.type))
    .join("|")
}

function requestIdOf(headers: Headers): string | null {
  const id = headers.get("x-request-id") ?? headers.get("openai-request-id") ?? headers.get("request-id")
  return id !== null && id.length > 0 ? id : null
}

async function storedStream(cassettePath: string): Promise<string> {
  const cassette = await readCassette(cassettePath)
  const interaction = cassette.interactions.find((item) => {
    if (item.kind !== "llm" || typeof item.response?.body !== "string") {
      return false
    }
    const type = item.response.headers["content-type"] ?? ""
    return type.includes("text/event-stream") || item.response.body.includes("data:")
  })
  if (interaction === undefined || interaction.kind !== "llm" || typeof interaction.response?.body !== "string") {
    const seen = cassette.interactions
      .filter((item) => item.kind === "llm")
      .map((item) => {
        if (item.kind !== "llm") {
          return ""
        }
        const type = item.response?.headers["content-type"] ?? "no-content-type"
        const kind = item.error?.type ?? typeof item.response?.body
        return `${type}/${kind}`
      })
    throw new Error(`cassette has no event-stream body (${seen.join(", ") || "no llm frames"})`)
  }
  return interaction.response.body
}

function noteUsage(input: number, output: number): void {
  spend.input += input
  spend.output += output
}

function estimatedUsd(): number {
  const price = PRICES[openaiModel] ?? { input: 2.5, output: 10 }
  return (spend.input * price.input + spend.output * price.output) / 1_000_000
}

function assertClean(text: string): void {
  if (openaiKey !== undefined && openaiKey.length > 0 && text.includes(openaiKey)) {
    throw new Error("recorded cassette contains the OpenAI API key")
  }
  if (/(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/.test(text)) {
    throw new Error("recorded cassette contains an sk- secret")
  }
}

async function guard(task: () => Promise<void>): Promise<void> {
  try {
    await task()
  } catch (error) {
    throw scrubError(error)
  }
}

function scrubError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(scrubText(message))
}

function scrubText(text: string): string {
  if (openaiKey === undefined || openaiKey.length === 0) {
    return text
  }
  return text.split(openaiKey).join("[REDACTED]")
}

function answerLine(stdout: string): string {
  const line = stdout.split("\n").find((item) => item.startsWith("ANSWER "))
  return line ?? ""
}

function tokenLine(stdout: string): { input: number; output: number } {
  const line = stdout.split("\n").find((item) => item.startsWith("TOKENS "))
  const parts = (line ?? "").split(" ")
  return { input: Number(parts[1] ?? "0"), output: Number(parts[2] ?? "0") }
}

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const cli = join(repoRoot, "packages/cli/dist/bin.js")
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: repoRoot,
      env: { ...process.env, OPENAI_MODEL: openaiModel },
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.once("error", reject)
    child.once("exit", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: scrubText(Buffer.concat(stderr).toString("utf8")),
      })
    })
  })
}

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
