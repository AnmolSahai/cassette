# agent-cassette-mcp-proxy

```bash
npm install agent-cassette-mcp-proxy
```

Transparent MCP record/replay for STDIO and Streamable HTTP. Wire framing stays in this package. Parsed JSON-RPC messages are stored with `recordInteraction` and served with `assertMatch` from `agent-cassette-core`.

`replay-strict` and `replay-hybrid` both serve MCP from the cassette and do not spawn or dial the real server. Hybrid mode exists so an LLM proxy can stay live while tool traffic stays locked to the recording. Matching is always strict.

## Programmatic API

```ts
import { startMcpProxy, stopMcpProxy } from "agent-cassette-mcp-proxy";

const recorded = await startMcpProxy({
  cassettePath: "run.cassette.json",
  mode: "record",
  transport: "stdio",
  command: "mcp-server",
  args: ["--stdio"],
});
await stopMcpProxy(recorded);

const replay = await startMcpProxy({
  cassettePath: "run.cassette.json",
  mode: "replay-strict",
  transport: "streamable-http",
  listen: { host: "127.0.0.1", port: 0 },
});
console.log(replay.url);
await stopMcpProxy(replay);
```

`startMcpProxy` resolves once the proxy is ready. `stop` is idempotent and flushes a recording.

### STDIO

| Option | Record | Replay |
| --- | --- | --- |
| `command` / `args` | Spawned as the MCP server. Its stdin and stdout are the proxied pipes. | Ignored. No child process is started. |
| `input` / `output` | Client streams. Default to `process.stdin` and `process.stdout` so a CLI can expose this process as the server. | Same. |

Messages are newline-delimited JSON-RPC. Record mode forwards the original line and writes the cassette when the response arrives. A server→client notification is written as soon as it arrives, so it keeps an earlier `seq` than the response it interrupted. `timing.offsetMs` is when the request started.

### Streamable HTTP

The proxy listens on `listen` (default `127.0.0.1` and an ephemeral port) at `path` (default `/mcp`). Point the MCP client at `handle.url`.

In record mode `upstream` is the real MCP endpoint (`http://127.0.0.1:3000/mcp`). The proxy can listen before `upstream` is known; a record request without it fails. POST, GET SSE, and DELETE are forwarded. `Mcp-Session-Id` is passed through. SSE bodies are streamed, not buffered, so a server can ask the client for something and then finish the tool result.

In replay mode the upstream is not contacted. JSON responses are served from the cassette. A recorded `text/event-stream` response, or any in-band server message that preceded the response, is replayed as SSE. GET replays server messages that were recorded on the GET stream.

The HTTP envelope stored on each frame is the request the client sent to this proxy, including raw headers. It is not part of the match hash, so the listen port can change. Do not strip headers before they reach `recordInteraction` / `assertMatch`; core redacts them.

## Sessions and protocol

Cassette session ids are `mcp-1`, `mcp-2`, … in the order live connections appear, or the `sessionId` option when every connection should share one chain. The live `Mcp-Session-Id` is only a map key. Replay binds the recorded header value back to the cassette id, so a new process still hits the recorded chain.

`session.protocolVersion` comes from `initialize` params and is updated from the server's `result.protocolVersion` for later frames. A different version or a different transport is a different request.

## What replay returns

- Client requests get the recorded JSON-RPC result or error, with the **live** request id.
- Client notifications get an empty `202` on HTTP and no stdout line on STDIO, after the frame is consumed.
- Server→client notifications and requests are emitted by the proxy. Client matching does not consume them.
- A client reply to a server request is checked against the recorded payload.
- A frame with `error` and no JSON-RPC response (the server exited, for example) is replayed as a JSON-RPC error whose `data.type` is the recorded error type.
- Divergence throws `CassetteMismatchError`, sets `handle.getFailure()`, and returns that message to the client (HTTP 409, or a JSON-RPC error line on STDIO). The cassette file is not modified. The proxy stays failed until `stop`.

Call `assertIntegrity` happens inside startup via `readCassette` before any replay frame is served. A tampered `match` hash refuses to start.

## Options

| Field | Meaning |
| --- | --- |
| `cassettePath` | `.cassette.json` path. |
| `mode` | `record`, `replay-strict`, or `replay-hybrid`. |
| `transport` | `stdio` or `streamable-http`. |
| `name` | Cassette name. Defaults to the file stem. |
| `recordedAt` | ISO timestamp. Omit for "now". `null` omits the field. |
| `append` | Continue an existing file instead of replacing it. |
| `rules` | Redaction rules. Use the same list at record and replay. |
| `onFailure` | Called once on the first mismatch or record error. |
| `requestTimeoutMs` | Record-mode HTTP upstream timeout. |
| `sessionId` | Pin one cassette session id. |
| `sink` | Shared `CassetteSink`. When set, this proxy does not read or write `cassettePath`. |
| `observeSink` | Replay-only sink for the calls that were served. Hybrid replay uses it for the live transcript. |
| `faults` | Replay-only tool faults (`error`, `timeout`, `ratelimit`, `latency`). A mutating fault opens the recovery path so a later unmatched call does not fail the replay. |
| `serverName` | Scopes `server` on a fault. With `--mcp-config` this is also the cassette session id. |
| `recovery` | Shared latch with the LLM proxy. The first mutating fault opens it. |
| `upstreamHeaders` | Merged into record-mode upstream requests. Client headers win. Replay ignores them. |

## Known gaps

- JSON-RPC batches are rejected. The current MCP spec does not use them.
- DELETE ends a live session but is not a cassette frame.
- Replay re-serializes JSON from the cassette. STDIO record forwards the server's original line; replay matches those bytes when the server's JSON uses the same key order the cassette stores (top-level JSON-RPC fields in schema order, nested params and results with sorted keys). Whitespace and extension fields are not preserved.
- SSE `id` / `Last-Event-ID` resume is not replayed. Events are sent again from the cassette.
- The legacy HTTP+SSE transport (separate SSE and POST endpoints) is not implemented.
- Server stderr is not recorded.
- Strict replay matches the request hash, so calls can arrive in any order. Identical calls still replay in recorded order.
- `@modelcontextprotocol/server-everything@2.4.1` was checked by hand over STDIO: `initialize`, `tools/list`, and `tools/call` echo replay with strict matching. Nested key order follows the cassette, so the replay bytes are not the server's original JSON text.
