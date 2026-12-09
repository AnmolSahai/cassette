# agent-cassette-llm-proxy

```bash
npm install agent-cassette-llm-proxy
```

Record and replay LLM HTTP calls for [Cassette](../../README.md). This package owns the OpenAI and Anthropic wire format: the local proxy, the in-process fetch interceptor, SSE assembly, and upstream forwarding. Matching, hashing, and redaction stay in `agent-cassette-core`.

Supported calls:

| Provider | Paths |
| --- | --- |
| OpenAI | `/v1/chat/completions`, `/v1/responses` (and the same suffixes on another host, such as Azure) |
| Anthropic | `/v1/messages` |

Other URLs are not LLM frames. The proxy returns 404. The interceptor and undici dispatcher pass them through.

## Modes

`mode` is a `CassetteMode` from `agent-cassette-core`.

| Mode | LLM behavior |
| --- | --- |
| `record` | Forward to the upstream. Redact, then append each completed exchange to `cassettePath`. A new session replaces that file. |
| `replay-strict` | `assertIntegrity` on open, then `assertMatch` in strict mode. Serve the recorded response. A divergent request throws `CassetteMismatchError` and does not consume the frame. The HTTP proxy turns that into **409** with `{ error: { type: "cassette_mismatch", reason, message } }`. |
| `replay-hybrid` | Live passthrough. Nothing is read from `cassettePath` for LLM frames, so model calls can change without disturbing MCP chains (those use other session ids). Set `recordTo` to append the live calls to a new cassette for diffing. |

LLM frames use the session id `llm:<provider>` unless `sessionId` is set. That is what lets hybrid replay send OpenAI live while an MCP session stays on its own chain. Do not put LLM frames in an MCP session id.

## What is stored

Requests are passed to `recordInteraction` and `assertMatch` raw:

- Auth headers are not stripped first. `authorization` and `x-api-key` are redacted by core. This proxy also redacts `openai-organization` and `openai-project`. Request ids (`x-request-id`, `openai-request-id`, `request-id`) are kept and replayed.
- JSON bodies are parsed once. OpenAI tool-call `arguments` and Anthropic `partial_json` stay strings.
- The stored URL for a loopback proxy request is the public origin (`https://api.openai.com` or `https://api.anthropic.com`), so a cassette recorded through the proxy matches one recorded by the interceptor.
- SSE responses are stored as the decoded event-stream text on `response.body`, including `data: [DONE]` and `event: response.completed`. Gzip, deflate, and brotli bodies are decoded before they are stored. `content-encoding` is not replayed. `timing.streamChunkOffsetsMs` has one entry per SSE event, in milliseconds from the start of that request. Replay with `preserveTiming: true` waits on those offsets. The default is instant replay, with the offsets still stored. Strict replay sends the same event bytes.
- Non-stream JSON is stored as parsed JSON. Replay re-serializes it, so object key order can change and the parsed value matches.
- A transport failure or timeout is an `error` frame (`transport`, `timeout`, or `cancelled`) and is replayed as 502, 504, or 499 JSON. An upstream HTTP error such as 401 is a normal response frame.

## HTTP proxy

Point the SDK base URL at the proxy. OpenAI's base URL includes `/v1`. Anthropic's does not.

```ts
import { startLlmProxy } from "agent-cassette-llm-proxy"

const proxy = await startLlmProxy({
  cassettePath: "run.cassette.json",
  mode: "record",
  listen: { host: "127.0.0.1", port: 4010 },
})

// OpenAI: baseURL = `${proxy.url}/v1`
// Anthropic: baseURL = proxy.url
await proxy.close()
```

`GET /healthz` returns `{ "ok": true }` and is not recorded.

`upstreams.openai` and `upstreams.anthropic` replace the public origin for live forwarding (a fake server, or a gateway). They are not written into the cassette. A non-canonical host such as Azure is forwarded and recorded as the client requested it.

## Fetch interceptor

For agents that call `fetch("https://api.openai.com/...")` directly:

```ts
import { createLlmSession, installLlmFetchInterceptor } from "agent-cassette-llm-proxy"

const session = await createLlmSession({
  cassettePath: "run.cassette.json",
  mode: "replay-strict",
})
const interceptor = installLlmFetchInterceptor(session)

// global fetch of OpenAI and Anthropic URLs is now served from the cassette

interceptor.restore()
await session.close()
```

Create the session before installing, or pass an already-wrapped `upstreamFetch`. Upstream calls run inside an async context so the interceptor does not record its own forward.

## undici dispatcher

Use this when the client takes an undici dispatcher (`undici.fetch`, `undici.request`). Node's built-in `fetch` does not use this dispatcher; patch that with `installLlmFetchInterceptor`.

```ts
import { fetch as undiciFetch } from "undici"
import { createLlmDispatcher, createLlmSession } from "agent-cassette-llm-proxy"

const session = await createLlmSession({ cassettePath: "run.cassette.json", mode: "record" })
const dispatcher = createLlmDispatcher(session)
await undiciFetch("https://api.openai.com/v1/chat/completions", { dispatcher, method: "POST", body })
await dispatcher.close()
await session.close()
```

`close()` also closes the fallback agent that handles non-LLM URLs.

## Child process / CLI

`cassette record -- npm run agent` cannot patch the child from the parent. Either point `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` at `startLlmProxy`, or spawn Node with the preload entry:

```ts
import { createRequire } from "node:module"
import { spawn } from "node:child_process"
import { LLM_PRELOAD_SPECIFIER, llmPreloadEnv } from "agent-cassette-llm-proxy"

const require = createRequire(import.meta.url)
const preload = require.resolve(LLM_PRELOAD_SPECIFIER)

spawn(process.execPath, ["--import", preload, "agent.js"], {
  env: {
    ...process.env,
    ...llmPreloadEnv({
      mode: "record",
      cassettePath: "run.cassette.json",
      recordTo: "live.cassette.json", // replay-hybrid only
      upstreams: { openai: "https://api.openai.com" },
    }),
  },
})
```

The preload reads `CASSETTE_PATH`, `CASSETTE_MODE` (`record` when unset), `CASSETTE_RECORD_TO`, `CASSETTE_UPSTREAM_OPENAI`, `CASSETTE_UPSTREAM_ANTHROPIC`, `CASSETTE_NAME`, `CASSETTE_RECORDED_AT`, `CASSETTE_PRESERVE_TIMING` (`1` or `true`), and `CASSETTE_TIMEOUT_MS`. It flushes on `beforeExit`. Calls are also written as each response completes. Build the package first so `agent-cassette-llm-proxy/preload` resolves to `dist/preload.js`.

Use the proxy or the preload, not both, for a single client. A client whose base URL is already the proxy is recorded by whichever layer sees the request first.

## Programmatic API

| Export | Role |
| --- | --- |
| `createLlmSession(options)` | Open a session. Replay-strict loads and checks integrity. Record and hybrid-with-`recordTo` create a cassette. |
| `session.dispatch(call)` | One raw call: `{ method, url, headers, body }`. Returns `{ status, headers, body }` where `body` is a `ReadableStream`. |
| `session.handles(url)` | True for supported LLM paths. |
| `session.getCassette()` | In-memory cassette. Replay-strict returns the loaded file. Hybrid without `recordTo` stays empty. |
| `session.close()` | Flush in-flight writes. Idempotent. |
| `startLlmProxy(options)` | HTTP server. `options.listen` is `{ host, port }` (`port: 0` picks a free port). Returns `{ url, port, host, session, close }`. |
| `installLlmFetchInterceptor(session)` | Patch global `fetch`. `restore()` puts it back. |
| `createLlmDispatcher(session, { fallback? })` | undici `Dispatcher`. |
| `llmPreloadEnv(options)` | Env block for a child process. |
| `installLlmPreloadFromEnv(env)` | Same install the preload entry runs. |
| `LLM_PRELOAD_SPECIFIER` | `"agent-cassette-llm-proxy/preload"`. |
| `isLlmRequestUrl(url)` | Path check, no session required. |
| `LlmProxyError` | Proxy failures (`statusCode` is the HTTP status). Mismatches stay `CassetteMismatchError`. |

`LlmSessionOptions` fields: `mode`, `cassettePath`, `recordTo`, `upstreams`, `recordOrigins`, `rules`, `name`, `recordedAt`, `meta`, `preserveTiming`, `timeoutMs` (default 120000), `maxBodyBytes` (default 32 MiB), `sessionId`, `upstreamFetch`, `sink`, `onFailure`, `sharedWriter`, `consumedPath`.

Pass a `CassetteSink` from `agent-cassette-core` (`CassetteJournal`) as `sink` when an MCP proxy must append to the same cassette. The session then does not read or write `cassettePath` itself. `sharedWriter` opens that journal on the file with a lock, which is what the fetch preload uses so a child process and the MCP proxy cannot clobber each other. Leave both unset for a session that owns the file alone.

Pass the same `rules` at record and replay. A rule that changes a matched field changes `inputHash`.

`sessionId` overrides `llm:<provider>`. A string applies to every provider. A partial map overrides one provider. Leave it unset unless two clients of the same provider must not share a chain.

## Tests

```bash
pnpm test
```

Unit tests use `src/testing/fake-llm.ts` and the fixtures in `fixtures/`. They cover record then replay-strict (JSON and SSE, including tool-call deltas), strict divergence, occurrence, integrity failure, hybrid live passthrough, redaction, the fetch interceptor, and the undici dispatcher.

`src/live.test.ts` calls the real APIs and is skipped unless `OPENAI_API_KEY` and/or `ANTHROPIC_API_KEY` is set. Optional `OPENAI_MODEL` (default `gpt-4o-mini`, which accepts both Chat Completions and Responses) and `ANTHROPIC_MODEL` (default `claude-3-5-haiku-latest`). The OpenAI cases record and strict-replay through the proxy, the fetch interceptor, and the CLI. They run in the `openai-live` job of `.github/workflows/benchmarks.yml`.

## Known gaps

- Overlapping calls are stored when the response completes. Strict replay matches the request hash when the call arrives, so parallel calls can complete in any order. Identical calls still replay in recorded order.
- Only Chat Completions, Responses, and Messages are LLM frames. Embeddings and other routes are not recorded.
- SSE replay preserves event bytes and per-event timing, not the original TCP packet sizes.
- JSON replay matches the parsed value. It is not a byte copy of the upstream payload.
- Request bodies are buffered. Response bodies stream.
- Clients that do not use `fetch` or undici (for example `axios` or `http.request`) need the HTTP proxy and a base URL.
- A mid-stream upstream failure is stored as an `error` frame. Replay returns the error JSON rather than the partial event stream.
- Default redaction is best-effort. Prompts and model text are kept on purpose. Read a cassette before committing it.
