# Cassette format

A cassette is one JSON file, conventionally `name.cassette.json`. It stores an agent run as ordered interaction frames: the model request and response, each MCP JSON-RPC exchange, and any other HTTP call the proxies decide to keep. Replay walks those frames. Git diffs the file as text.

Phase 1 is version `1`, implemented by `agent-cassette-core`. The schema is Zod. `parseCassette` rejects unknown versions and unknown fields on structural objects.

## Top level

| Field | Meaning |
| --- | --- |
| `version` | Integer `1`. |
| `name` | Short stable name. It is not a filesystem path. |
| `recordedAt` | Optional ISO-8601 timestamp. Omit it on fixtures you expect to re-record without a noisy diff. |
| `meta` | Optional string map. Conventional keys are `generator` and `description`. |
| `interactions` | Frames in commit order. `seq` must equal the array index, starting at 0. |

`id` defaults to the decimal `seq` (`"0"`, `"1"`, …). Random ids rewrite every recording. Use an explicit id only when something outside the file needs a stable handle.

## Example

This is the serializer's output for a two-frame run. The LLM call and the MCP call are different sessions, so each chain starts over. The Authorization value was `Bearer sk-…` and is stored as `[REDACTED]`.

```json
{
  "version": 1,
  "name": "read-file",
  "meta": {
    "description": "Example cassette",
    "generator": "agent-cassette-core@0.1.0"
  },
  "interactions": [
    {
      "seq": 0,
      "id": "0",
      "kind": "llm",
      "provider": "openai",
      "session": {
        "id": "llm:openai"
      },
      "request": {
        "method": "POST",
        "url": "https://api.openai.com/v1/chat/completions",
        "headers": {
          "authorization": "[REDACTED]",
          "content-type": "application/json"
        },
        "body": {
          "messages": [
            {
              "content": "Read notes.txt",
              "role": "user"
            }
          ],
          "model": "gpt-4o-mini",
          "temperature": 0,
          "tools": [
            {
              "function": {
                "name": "read_file"
              },
              "type": "function"
            }
          ]
        }
      },
      "response": {
        "status": 200,
        "headers": {
          "content-type": "application/json"
        },
        "body": {
          "choices": [
            {
              "finish_reason": "tool_calls",
              "message": {
                "role": "assistant"
              }
            }
          ],
          "id": "chatcmpl-example"
        }
      },
      "timing": {
        "offsetMs": 4,
        "durationMs": 320
      },
      "match": {
        "inputHash": "sha256:29d4fd06de782d6a526e3fb3deac721b9524f1357b0b65a7cfc834a7a7caf88a",
        "chainHash": "sha256:bbb53467b17c401c53d85c3a9b5c12e1a2c3279253bf96a948aa8dd3cb379c69",
        "occurrence": 0
      },
      "redactions": [
        {
          "path": "request.headers.authorization",
          "redactor": "sensitive-headers"
        }
      ]
    },
    {
      "seq": 1,
      "id": "1",
      "kind": "mcp",
      "transport": "stdio",
      "session": {
        "id": "mcp-1",
        "protocolVersion": "2025-06-18"
      },
      "direction": "client-to-server",
      "message": {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
          "arguments": {
            "path": "notes.txt"
          },
          "name": "read_file"
        }
      },
      "response": {
        "jsonrpc": "2.0",
        "id": 1,
        "result": {
          "content": [
            {
              "text": "hello",
              "type": "text"
            }
          ]
        }
      },
      "timing": {
        "offsetMs": 330,
        "durationMs": 6
      },
      "match": {
        "inputHash": "sha256:f67ae0b92ffc767e4cde1d30a7bbc9e6e183c651fe36abbafb6890f0e13a363e",
        "chainHash": "sha256:39e05bd3c0c7416c366f3f7bfd40ef8782bd22d01ebf762c5f6fcaadcd9758c5",
        "occurrence": 0
      },
      "redactions": []
    }
  ]
}
```

## Frames

Every frame has `seq`, `id`, `kind`, `timing`, `match`, and `redactions`. `timing.offsetMs` is milliseconds from the start of the recording to the start of the exchange. `timing.durationMs` is how long it took. `timing.streamChunkOffsetsMs` is optional and holds chunk offsets from the start of that request, for streamed LLM bodies once the LLM proxy assembles them.

`kind` is `llm`, `mcp`, or `http`.

**`llm`.** `provider` is `openai`, `anthropic`, or `generic`. `request` / `response` are HTTP. The default session id is `llm:<provider>` when the caller does not pass one. Headers are stored and redacted. They are not part of the match hash.

**`mcp`.** `transport` is `stdio` or `streamable-http`. `direction` is `client-to-server` or `server-to-client`. `message` is a JSON-RPC 2.0 request or notification. A request frame may include `response`, either a `result` or an `error` object (`code`, `message`, optional `data`). A notification has no `id` and must not include `response`. `stdio` frames must not include `http`. `streamable-http` frames must include an `http` envelope (`request.method`, `request.url`, `request.headers`, optional response status and headers). That envelope is stored so a transcript can show the listen URL. It is not part of the match hash.

**`http`.** A generic HTTP exchange for traffic that is neither an LLM provider call nor MCP. Same request/response shape as `llm`. Default session id is `http`.

`error` on any kind is reserved for a failure that produced no protocol response: `timeout`, `transport`, `protocol`, or `cancelled`, plus a message. A JSON-RPC error body is `response.error`, not this field.

## Matching

Replay compares a live request with recorded frames. Core normalizes and redacts the live request first, then hashes the match material. Record does the same steps before it writes, so the stored `match.inputHash` is the hash of the redacted request, never the raw one.

Normalization lowercases the HTTP method and header names, lowercases URL hosts, drops default ports and fragments, and sorts query parameters. Callers should pass the raw request. Do not pre-strip headers and do not parse a JSON string that the provider sent as a string (OpenAI tool-call `arguments` is the usual case). Doing either changes the hash.

Match material is canonical JSON: object keys sorted, no insignificant whitespace, `-0` folded to `0`. The hash string is `sha256:` plus 64 lowercase hex characters.

LLM material is `kind`, `provider`, `sessionId`, `method`, `url`, and `body` (`null` when the body was omitted). MCP material is `kind`, `transport`, `sessionId`, `protocolVersion` (`null` when omitted), `direction`, `messageType` (`request` or `notification`), `method`, and `params` (`null` when omitted). HTTP material is `kind`, `sessionId`, `method`, `url`, and `body`.

Deliberately absent from every hash: HTTP headers, JSON-RPC ids, response bodies, the streamable HTTP URL, and timing. Two calls that differ only by `Authorization` or by `id: 1` versus `id: "abc"` are the same request. Two calls that differ by tool arguments, model name, MCP method, transport, or protocol version are different requests.

Three more fields sit on `match`:

- `inputHash` — hash of this frame's material.
- `chainHash` — running hash **inside one `session.id`**. The first frame in a session hashes its `inputHash` alone. Each later frame hashes `previousChainHash + "\n" + inputHash`. Other sessions are not inputs. That is why the example's MCP frame starts a new chain instead of extending the LLM frame.
- `occurrence` — how many earlier frames in that same session have this `inputHash`. The second identical `tools/call` is occurrence `1` and can carry a different response.

`matchNext` / `assertMatch` take a mode:

- `strict` (default). Among unconsumed frames with the same kind, the same session id, and (for MCP) the same direction, the next frame in `seq` order must have the same `inputHash`. A mismatch throws `CassetteMismatchError` (via `assertMatch`) and does not consume the frame. The message names the seq, the session, and both summaries (`mcp client-to-server tools/call read_file`).
- `hash`. The first unconsumed candidate with the same `inputHash` wins, even if earlier different calls were not replayed. Occurrence order still distinguishes duplicates. This can return a response that was recorded after a state change the caller skipped. `replay-strict` must not use it. It exists for lookup and for tests that intentionally address a frame by content.

Server-to-client MCP frames are not candidates for a client-to-server match, and the reverse. A client replay can succeed while a progress notification sitting between two client calls stays unconsumed. The replay engine still has to emit those notifications; the matcher will not.

Session ids in the match request are cassette ids. The live `Mcp-Session-Id` from a new process will not equal `mcp-1`. The proxy maps a live connection onto the recorded session and passes that id into `assertMatch`.

`verifyIntegrity` recomputes `inputHash`, `chainHash`, and `occurrence`. `serializeCassette` and `readCassette` run it. `readCassette(path, { verify: false })` and `parseCassette` check schema only. Replay should refuse a cassette that fails integrity. Editing a tool argument without updating `match` fails the check. Editing only the response does not, because the response is not part of the input hash.

## Redaction

`recordInteraction` redacts, then hashes, then stores. Secrets should not appear in the file or inside `inputHash`. The placeholder for almost every secret is `[REDACTED]`. URL userinfo is the exception and becomes `REDACTED@host`, because brackets would parse as an IPv6 literal. Redaction is idempotent: a second pass adds no marks.

Default rules, in order:

1. **sensitive-headers.** Whole value of `authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `cookie`, `set-cookie`, `x-auth-token`, `x-access-token`, `x-goog-api-key`, and `token`.
2. **sensitive-keys.** Whole value of body fields whose names normalize to `apikey`, `token`, `accesstoken`, `refreshtoken`, `idtoken`, `clientsecret`, `secret`, `password`, `passwd`, `authorization`, `authtoken`, `privatekey`, `sessiontoken`, `bearertoken`, `signature`, or `sig`. `tokenCount` and `keyboard` are not matched. `api_key`, `api-key`, and `apiKey` are.
3. **sensitive-url.** Userinfo, and query parameters with those same sensitive names.
4. **secret-patterns.** Inline `Bearer` tokens, `sk-…` keys (OpenAI and Anthropic), `AKIA…` access key ids, `ghp_` / `github_pat_` tokens, Slack `xox…` tokens, `npm_` tokens, and PEM private keys.

`redactions` records `{ path, redactor }` for each replacement. Paths are dot-separated (`request.headers.authorization`, `request.body.messages.0.content`). The original secret is not stored, not even as a prefix or a length.

Pass `rules` to override the list. Rules earlier in the list win for objects and arrays: the first replacement stops the walk, so a rule that replaces `nested` with `[REDACTED]` hides anything inside it. String nodes are offered to every rule. Custom rules must be the same at record time and at match time. A rule that changes a matched field changes `inputHash`.

This is a best-effort secret scrub, not a guarantee. Prompts, tool arguments, and model text are kept on purpose. Review a cassette before committing it.

## Bytes on disk

`serializeCassette` writes UTF-8, two-space indent, and a trailing newline. Structural keys use a fixed order (`version` before `name`, `seq` before `kind`, `jsonrpc` before `id`). Every other object, including model bodies and MCP params, has its keys sorted. Array order is preserved. Two recordings of the same payloads serialize to the same bytes even if the runtime inserted object keys differently.

The on-disk order is not the hash input. Hashes use the compact canonical form described above. Do not hash the file bytes.

## State, pages, and errors

MCP is stateful: call 2 can change the result of call 4 even when call 4's arguments are identical. Strict mode handles that by requiring the same sequence inside a session. The two `list` frames share an `inputHash` and differ by `occurrence` and `chainHash`, and strict replay returns them in order. Matching `list` first, while `set_mode` is still the next client frame, diverges.

A page is not a special frame. `tools/list` with `{}` and `tools/list` with `{ "cursor": "p2" }` are different input hashes because `params` is inside the material. Record each page as its own interaction.

Overlapping calls are ordered by when `recordInteraction` commits them, which for a request/response pair is normally when the response arrives. `offsetMs` still records when the request started, so start order can disagree with `seq` if two calls are in flight. Strict replay follows `seq`.

## Tradeoffs

**Paired frames.** One request and its response are one object, so a diff shows the exchange together and replay has a single thing to return. Notifications stay one-way. The cost is completion order for overlapping calls, not wire order of every byte.

**Per-session chains.** A global chain would make hybrid replay impossible: a live LLM call would change every later MCP hash. The cost is session-id discipline. Mixing LLM frames into an MCP session id couples them again.

**Hash the redacted request, not the headers.** Re-runs get new request ids and new API keys. Including those would make every replay diverge, and including the key would write a secret into the hash. The cost is that two calls which differ only by a meaningful header look the same. Put that difference in the body or the MCP params if it should affect matching.

**Strict schema, integer version.** Typos and unknown fields fail immediately. The cost is that proxies cannot add a field ad hoc. Format changes go through `agent-cassette-core` and a version bump.

**Stable placeholder.** `[REDACTED]` keeps diffs and hashes calm across recordings. The cost is that the secret is unrecoverable, which is the point.

**`hash` mode is opt-in.** It finds a frame when the caller did not replay the prefix. It can also serve a stateful response out of causal order. Strict mode is the one that fails loudly.

## Notes for later phases

MCP proxy (`agent-cassette-mcp-proxy`): parse newline-delimited STDIO JSON-RPC and Streamable HTTP into messages. Store the HTTP envelope only for `streamable-http`. Match with the cassette's `session.id`, not the live session header. Emit server-to-client notifications yourself; client matching will not consume them. Call `recordInteraction` when the response is complete, and record notifications as they arrive so they keep an earlier `seq`.

LLM proxy (`agent-cassette-llm-proxy`): pass the raw HTTP request through. Assemble SSE into `response.body` and optional `streamChunkOffsetsMs`. Leave tool-argument strings as strings. One provider defaults to one session (`llm:openai`, `llm:anthropic`). Pass an explicit `sessionId` only when two clients of the same provider must not share a chain.

Replay and Vitest (`agent-cassette-vitest`): call `assertIntegrity` first. `replay-strict` uses `assertMatch` with mode `strict`. `replay-hybrid` strict-matches MCP sessions and does not match LLM sessions it is sending live. Pass the same `rules` array you recorded with.

`recordInteraction` rechecks integrity of the whole cassette on every append. That is quadratic in the number of frames and is fine for ordinary agent runs. A streaming recorder can replace it with an incremental chain later without changing the file format.
