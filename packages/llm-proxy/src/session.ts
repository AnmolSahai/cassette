import { mkdir, rename, writeFile } from "node:fs/promises"
import { basename, dirname } from "node:path"
import { ReadableStream } from "node:stream/web"

import { writeFileSync } from "node:fs"

import {
  assertIntegrity,
  assertMatch,
  canonicalize,
  CassetteJournal,
  CassetteMismatchError,
  createCassette,
  createMatchState,
  readCassette,
  recordInteraction,
  serializeCassette,
  type Cassette,
  type CassetteMode,
  type CassetteSink,
  type HttpRequest,
  type HttpResponse,
  type Interaction,
  type InteractionError,
  type LlmDraft,
  type LlmInteraction,
  type MatchState,
  type Provider,
  type RedactionRule,
  type Timing,
} from "agent-cassette-core"

import { runAsUpstream } from "./als.js"
import { assertNever } from "./assertNever.js"
import { concatBytes, contentTypeOf, decodeHttpBody, encodeHttpBody, isEventStream, maybeDecompress, toBytes } from "./body.js"
import { LlmProxyError } from "./errors.js"
import { llmFaultResponse, llmRecoveryBody, selectLlmFault, type FaultRecovery, type LlmFault, type LlmFaultEvent } from "./faults.js"
import { collectResponseHeaders, flattenHeaders, forwardRequestHeaders } from "./headers.js"
import {
  SUPPORTED_LLM_PATHS,
  detectProvider,
  forwardRequestUrl,
  isLlmRequestUrl,
  recordedRequestUrl,
  type KnownProvider,
  type LlmUpstreams,
} from "./providers.js"
import { llmRedactionRules } from "./redact.js"
import { splitSseEvents } from "./sse.js"

const GENERATOR = "agent-cassette-llm-proxy@0.1.0"
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024

export interface LlmIncomingCall {
  method: string
  /** Absolute URL the client used. Loopback proxy URLs are rewritten before matching. */
  url: string
  headers?: Record<string, string | string[] | undefined>
  body?: Uint8Array | string
}

export interface LlmDispatchResult {
  status: number
  headers: Record<string, string>
  body: ReadableStream<Uint8Array>
}

export interface LlmSessionOptions {
  mode: CassetteMode
  /** Source cassette for replay-strict. Output path for record. Ignored for LLM frames in replay-hybrid. */
  cassettePath: string
  /**
   * replay-hybrid only. Live calls are appended to this new cassette for diffing.
   * Nothing is served from `cassettePath`.
   */
  recordTo?: string
  /** Where to forward live calls. Defaults to the public provider origin. */
  upstreams?: LlmUpstreams
  /** Origin stored for loopback proxy requests. Defaults to the public API origin. */
  recordOrigins?: LlmUpstreams
  rules?: readonly RedactionRule[]
  name?: string
  recordedAt?: string
  meta?: Record<string, string>
  /** When true, replay waits on recorded `durationMs` and `streamChunkOffsetsMs`. */
  preserveTiming?: boolean
  timeoutMs?: number
  maxBodyBytes?: number
  /**
   * Overrides the default `llm:<provider>` session id. A string applies to every
   * provider. Leave unset so hybrid replay can send one provider live without
   * disturbing other chains.
   */
  sessionId?: string | Partial<Record<Provider, string>>
  /** Fetch used for upstream calls. Captured at construction; defaults to global fetch. */
  upstreamFetch?: typeof fetch
  /**
   * Shared cassette. When set, this session does not read or write `cassettePath`
   * itself. Record and hybrid append here; replay-strict matches against `getCassette()`.
   */
  sink?: CassetteSink
  /** Fired once for a strict mismatch, before the error is returned to the client. */
  onFailure?: (error: Error) => void
  /**
   * Open `cassettePath` (or `recordTo`) as a cross-process journal.
   * The fetch preload sets this so it can share a file with the MCP proxy.
   */
  sharedWriter?: boolean
  /** Replay writes consumed LLM seqs here so the parent process can see them. */
  consumedPath?: string
  /** Replay-only. `llm=error:529|overloaded` and `llm=ratelimit`. */
  faults?: readonly LlmFault[]
  /** Shared with the MCP proxies. A mutating fault opens the recovery path. */
  recovery?: FaultRecovery
}

interface ChunkArrival {
  byteLength: number
  at: number
}

interface PreparedCall {
  provider: KnownProvider
  request: HttpRequest
  rawBody: Uint8Array | undefined
}

interface CommitInput {
  response?: HttpResponse
  error?: InteractionError
  timing: Timing
}

export class LlmSession {
  readonly mode: CassetteMode
  private cassette: Cassette
  private matchState: MatchState = createMatchState()
  private readonly outputPath: string | undefined
  private readonly rules: readonly RedactionRule[]
  private readonly upstreams: LlmUpstreams | undefined
  private readonly recordOrigins: LlmUpstreams | undefined
  private readonly preserveTiming: boolean
  private readonly timeoutMs: number
  private readonly maxBodyBytes: number
  private readonly sessionIdOption: LlmSessionOptions["sessionId"]
  private readonly upstreamFetch: typeof fetch
  private readonly sink: CassetteSink | undefined
  private readonly onFailure: ((error: Error) => void) | undefined
  private readonly consumedPath: string | undefined
  private failureNoted = false
  private readonly faults: readonly LlmFault[]
  private readonly recovery: FaultRecovery | undefined
  private readonly faultEvents: LlmFaultEvent[] = []
  private llmCalls = 0
  private readonly startedAt = performance.now()
  private lock: Promise<void> = Promise.resolve()
  private readonly pending = new Set<Promise<void>>()
  private closed = false
  private closePromise: Promise<void> | undefined

  private constructor(options: LlmSessionOptions, cassette: Cassette, outputPath: string | undefined, sink: CassetteSink | undefined) {
    this.mode = options.mode
    this.cassette = cassette
    this.outputPath = outputPath
    this.rules = llmRedactionRules(options.rules)
    this.upstreams = options.upstreams
    this.recordOrigins = options.recordOrigins
    this.preserveTiming = options.preserveTiming ?? false
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.sessionIdOption = options.sessionId
    this.upstreamFetch = options.upstreamFetch ?? globalThis.fetch.bind(globalThis)
    this.sink = sink
    this.onFailure = options.onFailure
    this.consumedPath = options.consumedPath
    this.faults = options.faults ?? []
    this.recovery = options.recovery
  }

  static async open(options: LlmSessionOptions): Promise<LlmSession> {
    const sink = options.sink ?? (options.sharedWriter === true ? await openSharedSink(options) : undefined)
    if (sink !== undefined) {
      const cassette = sink.getCassette()
      if (options.mode === "replay-strict") {
        assertIntegrity(cassette)
      }
      return new LlmSession(options, cassette, undefined, sink)
    }
    const outputPath = outputPathFor(options)
    const cassette = await loadCassette(options, outputPath)
    if (options.mode === "replay-strict") {
      assertIntegrity(cassette)
    }
    const session = new LlmSession(options, cassette, outputPath, undefined)
    if (outputPath !== undefined) {
      await session.persist()
    }
    return session
  }

  /** Absolute URL of a call this session records or replays. */
  handles(url: string): boolean {
    return isLlmRequestUrl(url)
  }

  getCassette(): Cassette {
    return this.cassette
  }

  /** Seqs consumed by strict replay. Empty in record mode. */
  getConsumedSeqs(): readonly number[] {
    return this.matchState.consumed
  }

  getFaults(): readonly LlmFaultEvent[] {
    return this.faultEvents
  }

  /**
   * Record, replay, or forward one LLM call.
   * Pass the raw request. Headers are not stripped and JSON strings are not reparsed.
   * Strict divergence throws `CassetteMismatchError`.
   */
  async dispatch(call: LlmIncomingCall): Promise<LlmDispatchResult> {
    if (this.closed) {
      throw new LlmProxyError("LLM session is closed", 503)
    }
    const provider = providerOf(call.url)
    if (provider === undefined) {
      throw new LlmProxyError(unsupportedMessage(call.method, call.url), 404)
    }
    const headers = flattenHeaders(call.headers)
    const rawBody = toBytes(call.body)
    if (rawBody !== undefined && rawBody.byteLength > this.maxBodyBytes) {
      throw new LlmProxyError("LLM request body exceeds the configured limit", 413)
    }
    const request: HttpRequest = {
      method: call.method,
      url: recordedRequestUrl(call.url, provider, this.recordOrigins),
      headers,
    }
    const decoded = rawBody === undefined ? undefined : decodeHttpBody(rawBody, contentTypeOf(headers))
    if (decoded !== undefined) {
      request.body = decoded
    }
    const prepared: PreparedCall = { provider, request, rawBody }
    switch (this.mode) {
      case "replay-strict":
        return this.replay(prepared)
      case "record":
        return this.live(prepared, true)
      case "replay-hybrid": {
        const fault = this.nextLlmFault()
        if (fault !== undefined) {
          return this.emitLlmFault(fault.fault, fault.occurrence, prepared.provider)
        }
        return this.live(prepared, this.outputPath !== undefined || this.sink !== undefined)
      }
      default:
        return assertNever(this.mode)
    }
  }

  async close(): Promise<void> {
    this.closePromise ??= this.finish()
    await this.closePromise
  }

  private async finish(): Promise<void> {
    this.closed = true
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
    await this.exclusive(async () => undefined)
    if (this.consumedPath !== undefined) {
      writeFileSync(this.consumedPath, JSON.stringify([...this.matchState.consumed]))
    }
  }

  private async replay(prepared: PreparedCall): Promise<LlmDispatchResult> {
    const pending = this.nextLlmFault()
    let interaction: Interaction
    try {
      interaction = await this.exclusive(async () => {
        const matched = assertMatch(
          this.cassette,
          this.matchState,
          {
            kind: "llm",
            provider: prepared.provider,
            ...this.sessionFields(prepared.provider),
            request: prepared.request,
          },
          { mode: "strict", rules: this.rules },
        )
        this.matchState = matched.state
        return matched.interaction
      })
    } catch (error) {
      if (this.recovery?.active() === true && error instanceof CassetteMismatchError) {
        if (pending !== undefined) {
          return this.emitLlmFault(pending.fault, pending.occurrence, prepared.provider)
        }
        return this.recoveryResponse()
      }
      const enriched = enrichLlmMismatch(error, this.cassette, prepared.request)
      this.noteFailure(enriched)
      throw enriched
    }
    if (pending !== undefined) {
      return this.emitLlmFault(pending.fault, pending.occurrence, prepared.provider)
    }
    if (interaction.kind !== "llm") {
      throw new LlmProxyError("Strict replay matched a non-LLM interaction")
    }
    if (interaction.response === undefined) {
      if (interaction.error !== undefined) {
        return replayError(interaction.error, interaction.timing, this.preserveTiming)
      }
      throw new LlmProxyError(`Recorded LLM interaction ${interaction.seq} has no response`, 502)
    }
    return replayHttpResponse(interaction.response, interaction.timing, this.preserveTiming)
  }

  private async live(prepared: PreparedCall, record: boolean): Promise<LlmDispatchResult> {
    const started = performance.now()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const cancel = new AbortController()
    const signal = AbortSignal.any([timeout, cancel.signal])
    const forwardUrl = forwardRequestUrl(
      prepared.request.url,
      prepared.provider,
      this.upstreams,
      this.recordOrigins,
    )
    let upstream: Response
    try {
      upstream = await runAsUpstream(() =>
        this.upstreamFetch(forwardUrl, {
          method: prepared.request.method,
          headers: upstreamRequestHeaders(prepared.request.headers),
          body: prepared.rawBody === undefined ? undefined : Buffer.from(prepared.rawBody),
          signal,
          redirect: "manual",
        }),
      )
    } catch (err) {
      const error = classifyFetchError(err, timeout, cancel.signal)
      if (record) {
        const stored = await this.commit(prepared, { error, timing: this.timing(started) })
        return replayError(stored.error ?? error, stored.timing, false)
      }
      return replayError(error, this.timing(started), false)
    }
    return this.streamUpstream(prepared, upstream, record, started, timeout, cancel)
  }

  private streamUpstream(
    prepared: PreparedCall,
    upstream: Response,
    record: boolean,
    started: number,
    timeout: AbortSignal,
    cancel: AbortController,
  ): LlmDispatchResult {
    const encoding = upstream.headers.get("content-encoding") ?? undefined
    const headers = collectResponseHeaders(upstream.headers)
    const contentType = contentTypeOf(headers)
    const sse = isEventStream(contentType)
    const decodedBody = maybeDecompress(upstream.body, encoding)
    let resolveDone: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    this.track(done)
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const chunks: Uint8Array[] = []
        const arrivals: ChunkArrival[] = []
        const reader = decodedBody.getReader()
        let recorded = false
        try {
          for (;;) {
            const next = await reader.read()
            if (next.done) {
              break
            }
            chunks.push(next.value)
            if (sse) {
              arrivals.push({ byteLength: next.value.byteLength, at: performance.now() })
            }
            controller.enqueue(next.value)
          }
          if (record) {
            const bytes = concatBytes(chunks)
            const body = sse ? Buffer.from(bytes).toString("utf8") : decodeHttpBody(bytes, contentType)
            const response: HttpResponse = { status: upstream.status, headers }
            if (body !== undefined) {
              response.body = body
            }
            const offsets = sse && typeof body === "string" ? sseOffsets(body, arrivals, started) : undefined
            await this.commit(prepared, {
              response,
              timing: this.timing(started, offsets),
            })
            recorded = true
          }
          controller.close()
        } catch (err) {
          if (record && !recorded) {
            const error = classifyFetchError(err, timeout, cancel.signal)
            try {
              await this.commit(prepared, { error, timing: this.timing(started) })
            } catch {
              // The stream error is the one the caller should see.
            }
          }
          controller.error(err instanceof Error ? err : new Error("LLM stream failed"))
        } finally {
          resolveDone()
        }
      },
    })
    return { status: upstream.status, headers, body: stream }
  }

  /**
   * Count this replayed LLM call. The fault, when one matches, is applied
   * only after the pool match succeeds, or while answering a recovery call.
   */
  private nextLlmFault(): { fault: LlmFault; occurrence: number } | undefined {
    if (this.mode === "record" || this.faults.length === 0) {
      return undefined
    }
    const occurrence = this.llmCalls + 1
    this.llmCalls = occurrence
    const fault = selectLlmFault(this.faults, occurrence)
    if (fault === undefined) {
      return undefined
    }
    return { fault, occurrence }
  }

  private emitLlmFault(fault: LlmFault, occurrence: number, provider: PreparedCall["provider"]): LlmDispatchResult {
    const response = llmFaultResponse(fault, occurrence, provider)
    this.faultEvents.push(response.event)
    this.recovery?.activate()
    const bytes = Buffer.from(response.body)
    return {
      status: response.status,
      headers: response.headers,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
    }
  }

  private recoveryResponse(): LlmDispatchResult {
    const bytes = Buffer.from(llmRecoveryBody())
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
    }
  }

  private noteFailure(error: Error): void {
    if (this.failureNoted) {
      return
    }
    this.failureNoted = true
    try {
      this.onFailure?.(error)
    } catch {
      // The mismatch is the error the caller should see.
    }
  }

  private async commit(prepared: PreparedCall, input: CommitInput): Promise<LlmInteraction> {
    return this.exclusive(async () => {
      const draft: LlmDraft = {
        kind: "llm",
        provider: prepared.provider,
        ...this.sessionFields(prepared.provider),
        request: prepared.request,
        timing: input.timing,
      }
      if (input.response !== undefined) {
        draft.response = input.response
      }
      if (input.error !== undefined) {
        draft.error = input.error
      }
      if (this.sink !== undefined) {
        this.cassette = await this.sink.append(draft, { rules: this.rules })
      } else {
        this.cassette = recordInteraction(this.cassette, draft, { rules: this.rules })
        await this.persist()
      }
      const interaction = this.cassette.interactions[this.cassette.interactions.length - 1]
      if (interaction === undefined || interaction.kind !== "llm") {
        throw new LlmProxyError("Recording did not append an LLM interaction")
      }
      return interaction
    })
  }

  private sessionFields(provider: KnownProvider): { sessionId: string } | Record<string, never> {
    const sessionId = this.sessionIdFor(provider)
    return sessionId === undefined ? {} : { sessionId }
  }

  private sessionIdFor(provider: Provider): string | undefined {
    const configured = this.sessionIdOption
    if (configured === undefined) {
      return undefined
    }
    if (typeof configured === "string") {
      return configured
    }
    return configured[provider]
  }

  private timing(started: number, streamChunkOffsetsMs?: readonly number[]): Timing {
    const timing: Timing = {
      offsetMs: Math.max(0, Math.round(started - this.startedAt)),
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    }
    if (streamChunkOffsetsMs !== undefined && streamChunkOffsetsMs.length > 0) {
      timing.streamChunkOffsetsMs = streamChunkOffsetsMs.map((value) => Math.max(0, Math.round(value)))
    }
    return timing
  }

  private async persist(): Promise<void> {
    if (this.outputPath === undefined) {
      return
    }
    await mkdir(dirname(this.outputPath), { recursive: true })
    const payload = serializeCassette(this.cassette)
    const temporary = `${this.outputPath}.${process.pid}.tmp`
    await writeFile(temporary, payload)
    await rename(temporary, this.outputPath)
  }

  private async exclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.lock
    let release: () => void = () => undefined
    this.lock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }

  private track(promise: Promise<void>): void {
    this.pending.add(promise)
    void promise.finally(() => {
      this.pending.delete(promise)
    })
  }
}

export async function createLlmSession(options: LlmSessionOptions): Promise<LlmSession> {
  return LlmSession.open(options)
}

function outputPathFor(options: LlmSessionOptions): string | undefined {
  switch (options.mode) {
    case "record":
      return options.cassettePath
    case "replay-strict":
      return undefined
    case "replay-hybrid":
      return options.recordTo
    default:
      return assertNever(options.mode)
  }
}

async function loadCassette(options: LlmSessionOptions, outputPath: string | undefined): Promise<Cassette> {
  if (options.mode === "replay-strict") {
    try {
      return await readCassette(options.cassettePath)
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        throw new LlmProxyError(`Cassette not found at ${options.cassettePath}`, 404)
      }
      throw err
    }
  }
  const path = outputPath ?? options.cassettePath
  return createCassette(options.name ?? cassetteName(path), {
    ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
    meta: { generator: GENERATOR, ...options.meta },
  })
}

function cassetteName(filePath: string): string {
  const base = basename(filePath)
  const stripped = base.endsWith(".cassette.json")
    ? base.slice(0, -".cassette.json".length)
    : base.replace(/\.json$/i, "")
  return stripped.length > 0 ? stripped : "llm"
}

function providerOf(url: string): KnownProvider | undefined {
  return detectProvider(url)
}

function unsupportedMessage(method: string, url: string): string {
  return `agent-cassette-llm-proxy does not handle ${method} ${url}. Supported paths: ${SUPPORTED_LLM_PATHS.join(", ")}.`
}

function classifyFetchError(err: unknown, timeout: AbortSignal, cancel: AbortSignal): InteractionError {
  if (timeout.aborted || (err instanceof Error && err.name === "TimeoutError")) {
    return { type: "timeout", message: "Upstream LLM request timed out" }
  }
  if (cancel.aborted || (err instanceof Error && err.name === "AbortError")) {
    return { type: "cancelled", message: "LLM request was cancelled" }
  }
  const message = err instanceof Error && err.message.length > 0 ? err.message : "Upstream LLM request failed"
  return { type: "transport", message }
}

function upstreamRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const forwarded = forwardRequestHeaders(headers)
  // Ask for the decoded payload. A compressed body plus a leftover content-encoding
  // makes a second inflate fail and resets the client connection.
  forwarded["accept-encoding"] = "identity"
  return forwarded
}

function replayError(error: InteractionError, timing: Timing, preserveTiming: boolean): LlmDispatchResult {
  const status = error.type === "timeout" ? 504 : error.type === "cancelled" ? 499 : 502
  const bytes = Buffer.from(JSON.stringify({ error: { type: error.type, message: error.message } }))
  return {
    status,
    headers: { "content-type": "application/json" },
    body: timedStream([bytes], preserveTiming ? [timing.durationMs] : undefined, preserveTiming),
  }
}

function replayHttpResponse(
  response: HttpResponse,
  timing: Timing,
  preserveTiming: boolean,
): LlmDispatchResult {
  const contentType = contentTypeOf(response.headers)
  if (isEventStream(contentType)) {
    if (typeof response.body !== "string") {
      throw new LlmProxyError("Recorded event-stream response body is not a string")
    }
    const events = splitSseEvents(response.body).map((event) => Buffer.from(event))
    return {
      status: response.status,
      headers: { ...response.headers },
      body: timedStream(events, timing.streamChunkOffsetsMs, preserveTiming),
    }
  }
  const bytes = encodeHttpBody(response.body)
  const payloads = bytes.byteLength > 0 ? [bytes] : []
  return {
    status: response.status,
    headers: { ...response.headers },
    body: timedStream(payloads, preserveTiming ? [timing.durationMs] : undefined, preserveTiming),
  }
}

function timedStream(
  payloads: readonly Uint8Array[],
  offsetsMs: readonly number[] | undefined,
  preserveTiming: boolean,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const origin = performance.now()
      for (let index = 0; index < payloads.length; index += 1) {
        const payload = payloads[index]
        if (payload === undefined) {
          continue
        }
        if (preserveTiming) {
          const target = offsetsMs?.[index] ?? 0
          const wait = target - (performance.now() - origin)
          if (wait > 0) {
            await delay(wait)
          }
        }
        controller.enqueue(payload)
      }
      controller.close()
    },
  })
}

function sseOffsets(body: string, arrivals: readonly ChunkArrival[], started: number): number[] {
  const events = splitSseEvents(body)
  const ends: number[] = []
  let cursor = 0
  for (const event of events) {
    cursor += Buffer.byteLength(event)
    ends.push(cursor)
  }
  const offsets: number[] = []
  let received = 0
  let eventIndex = 0
  for (const arrival of arrivals) {
    received += arrival.byteLength
    const at = Math.max(0, Math.round(arrival.at - started))
    while (eventIndex < ends.length && received >= (ends[eventIndex] ?? Number.POSITIVE_INFINITY)) {
      offsets.push(at)
      eventIndex += 1
    }
  }
  const lastArrival = arrivals[arrivals.length - 1]
  const last = lastArrival === undefined ? 0 : Math.max(0, Math.round(lastArrival.at - started))
  while (offsets.length < events.length) {
    offsets.push(last)
  }
  return offsets
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function openSharedSink(options: LlmSessionOptions): Promise<CassetteSink> {
  const path = outputPathFor(options) ?? options.cassettePath
  const existing = await readOptionalCassette(path)
  const cassette =
    existing ??
    createCassette(options.name ?? cassetteName(path), {
      ...(options.recordedAt !== undefined ? { recordedAt: options.recordedAt } : {}),
      meta: { generator: GENERATOR, ...options.meta },
    })
  return CassetteJournal.create({
    cassette,
    path,
    sharedFile: true,
    rules: llmRedactionRules(options.rules),
  })
}

async function readOptionalCassette(path: string): Promise<Cassette | undefined> {
  try {
    return await readCassette(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined
    }
    throw error
  }
}

function enrichLlmMismatch(error: unknown, cassette: Cassette, request: HttpRequest): Error {
  if (!(error instanceof CassetteMismatchError)) {
    return error instanceof Error ? error : new LlmProxyError("LLM replay failed")
  }
  if (error.message.includes("Closest candidate")) {
    return error
  }
  const expected =
    error.expected === undefined
      ? undefined
      : cassette.interactions.find((item) => item.seq === error.expected?.seq)
  if (expected === undefined || (expected.kind !== "llm" && expected.kind !== "http")) {
    return error
  }
  const left = canonicalize({
    method: expected.request.method,
    url: expected.request.url,
    body: expected.request.body ?? null,
  })
  const right = canonicalize({
    method: request.method,
    url: request.url,
    body: request.body ?? null,
  })
  if (left === right) {
    return error
  }
  return new CassetteMismatchError(
    `${error.message}\n\nexpected ${left}\nreceived ${right}`,
    error.reason,
    error.actualHash,
    error.expected,
  )
}
