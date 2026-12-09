import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { McpProxyError } from "./errors.js";
import { delay } from "./faults.js";
import { corsHeaders, forwardRequestHeaders, headersFromFetch, headersFromRaw, serveHeaders } from "./headers.js";
import { MCP_PROXY_PATH, type McpProxyHandle, type McpProxyOptions } from "./options.js";
import { createSseParser, formatSseMessage } from "./sse.js";
import type { CassetteStore, HttpEnvelope, LiveHttpRequest, LiveHttpResponse, ReplayOutcome } from "./store.js";
import { divergenceError, parseWireText, syntheticError, type JsonRpcId, type WireMessage } from "./wire.js";

const BODY_LIMIT = 8 * 1024 * 1024;

export async function startHttpProxy(options: McpProxyOptions, store: CassetteStore): Promise<McpProxyHandle> {
  const path = options.path ?? MCP_PROXY_PATH;
  const host = options.listen?.host ?? "127.0.0.1";
  const port = options.listen?.port ?? 0;
  const upstream = options.upstream === undefined || options.upstream.length === 0 ? undefined : new URL(options.upstream);
  const listeners = new Map<string, Set<ServerResponse>>();
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      store,
      path,
      host,
      port: addressPort(server) ?? port,
      upstream,
      listeners,
      requestTimeoutMs: options.requestTimeoutMs,
      upstreamHeaders: options.upstreamHeaders,
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        writeJson(res, 500, syntheticError(null, message));
      } else {
        res.end();
      }
    });
  });
  server.requestTimeout = 0;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = listenAddress(server, path);

  let stopPromise: Promise<void> | undefined;
  return {
    mode: options.mode,
    transport: "streamable-http",
    cassettePath: options.cassettePath,
    address: { host: address.host, port: address.port },
    url: address.url,
    getCassette: () => store.getCassette(),
    getFailure: () => store.getFailure(),
    getConsumedSeqs: () => store.getConsumedSeqs(),
    getFaults: () => store.getFaults(),
    stop: () => {
      stopPromise ??= (async () => {
        for (const socket of sockets) {
          socket.destroy();
        }
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error !== undefined && error !== null) {
                reject(error);
                return;
              }
              resolve();
            });
          });
        }
        await store.flush();
      })();
      return stopPromise;
    },
  };
}

interface HttpContext {
  store: CassetteStore;
  path: string;
  host: string;
  port: number;
  upstream: URL | undefined;
  listeners: Map<string, Set<ServerResponse>>;
  requestTimeoutMs: number | undefined;
  upstreamHeaders: Record<string, string> | undefined;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: HttpContext): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname !== ctx.path) {
    writeJson(res, 404, syntheticError(null, `Unknown MCP path ${pathname}`));
    return;
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "OPTIONS") {
    res.writeHead(204, {
      ...corsHeaders(),
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization, Last-Event-ID",
    });
    res.end();
    return;
  }
  const httpRequest = liveRequest(req, ctx);
  if (method === "DELETE") {
    await handleDelete(req, res, ctx, httpRequest);
    return;
  }
  if (method === "GET") {
    await handleGet(req, res, ctx, httpRequest);
    return;
  }
  if (method !== "POST") {
    writeJson(res, 405, syntheticError(null, `Unsupported method ${method}`));
    return;
  }
  const body = await readBody(req);
  const wire = parseWireText(body);
  if (wire === undefined) {
    writeJson(res, 400, syntheticError(null, "Parse error"));
    return;
  }
  if (ctx.store.servesFromCassette) {
    await serveReplay(res, ctx, wire, httpRequest);
    return;
  }
  await serveRecord(res, ctx, wire, httpRequest, body);
}

async function serveReplay(
  res: ServerResponse,
  ctx: HttpContext,
  wire: WireMessage,
  httpRequest: LiveHttpRequest,
): Promise<void> {
  let outcome: ReplayOutcome;
  try {
    outcome = ctx.store.replayClient({ wire, http: httpRequest });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const id = wire.type === "request" ? wire.message.id : wire.type === "response" ? wire.message.id : null;
    writeJson(res, 409, divergenceError(id, message));
    return;
  }
  if (outcome.delayMs !== undefined) {
    await delay(outcome.delayMs);
  }
  if (outcome.drop === true) {
    res.destroy();
    return;
  }
  writeReplay(res, outcome);
  flushStandalone(ctx, outcome.sessionId);
}

function writeReplay(res: ServerResponse, outcome: ReplayOutcome): void {
  const messages = [...outcome.prelude, ...(outcome.response !== undefined ? [outcome.response] : []), ...outcome.postlude];
  if (outcome.response === undefined && outcome.prelude.length === 0 && outcome.postlude.length === 0) {
    res.writeHead(outcome.status, serveHeaders(outcome.headers));
    res.end();
    return;
  }
  if (outcome.sse) {
    res.writeHead(outcome.status, {
      ...serveHeaders(outcome.headers, "text/event-stream"),
      "cache-control": "no-cache",
    });
    for (const message of messages) {
      res.write(formatSseMessage(message.json));
    }
    res.end();
    return;
  }
  const body = outcome.response?.json ?? messages[0]?.json ?? "";
  res.writeHead(outcome.status, serveHeaders(outcome.headers, "application/json"));
  res.end(body);
}

async function serveRecord(
  res: ServerResponse,
  ctx: HttpContext,
  wire: WireMessage,
  httpRequest: LiveHttpRequest,
  body: string,
): Promise<void> {
  const upstream = ctx.upstream;
  if (upstream === undefined) {
    throw new McpProxyError("Streamable HTTP record mode requires upstream");
  }
  const begun = ctx.store.beginClient({ wire, http: httpRequest });
  const controller = new AbortController();
  const timeout = startTimeout(ctx.requestTimeoutMs, controller);
  try {
    const upstreamResponse = await fetch(targetUrl(upstream, httpRequest.url), {
      method: "POST",
      headers: upstreamHeaders(ctx, httpRequest.headers),
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    const responseHeaders = headersFromFetch(upstreamResponse.headers);
    const liveResponse: LiveHttpResponse = { status: upstreamResponse.status, headers: responseHeaders };
    if (begun.notificationToken !== undefined) {
      ctx.store.completeNotification(begun.notificationToken, liveResponse);
      res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders));
      res.end(Buffer.from(await upstreamResponse.arrayBuffer()));
      return;
    }
    if (wire.type === "response") {
      res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders));
      res.end(Buffer.from(await upstreamResponse.arrayBuffer()));
      return;
    }
    const contentType = upstreamResponse.headers.get("content-type") ?? "";
    const envelope: HttpEnvelope = { request: httpRequest, response: liveResponse };
    if (contentType.includes("text/event-stream") && upstreamResponse.body !== null) {
      res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders, "text/event-stream"));
      await pumpSse(upstreamResponse.body, res, (data) => {
        const eventWire = parseWireText(data);
        if (eventWire !== undefined) {
          ctx.store.noteServer({ wire: eventWire, http: envelope, sessionId: begun.sessionId });
        }
      });
      return;
    }
    const text = await upstreamResponse.text();
    const eventWire = text.trim().length === 0 ? undefined : parseWireText(text);
    if (eventWire !== undefined) {
      ctx.store.noteServer({ wire: eventWire, http: envelope, sessionId: begun.sessionId });
    } else if (wire.type === "request") {
      ctx.store.failClientRequest(begun.sessionId, wire.message.id, {
        type: "protocol",
        message: `Upstream returned HTTP ${upstreamResponse.status} without a JSON-RPC response`,
      }, liveResponse);
    }
    res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders, contentType || undefined));
    res.end(text);
  } catch (error) {
    const timedOut = isTimeout(error);
    const interactionError = {
      type: timedOut ? "timeout" as const : "transport" as const,
      message: error instanceof Error ? error.message : String(error),
    };
    if (begun.notificationToken !== undefined) {
      ctx.store.failNotification(begun.notificationToken, interactionError);
    }
    if (begun.requestId !== undefined) {
      ctx.store.failClientRequest(begun.sessionId, begun.requestId, interactionError, { status: 502, headers: {} });
      if (!res.headersSent) {
        writeJson(res, 502, syntheticError(begun.requestId, interactionError.message, { type: interactionError.type }));
        return;
      }
    }
    if (!res.headersSent) {
      writeJson(res, 502, syntheticError(requestId(wire), interactionError.message));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

async function handleGet(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HttpContext,
  httpRequest: LiveHttpRequest,
): Promise<void> {
  if (ctx.store.servesFromCassette) {
    let sessionId: string;
    try {
      sessionId = ctx.store.sessionForHttp(httpRequest);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeJson(res, 409, divergenceError(null, message));
      return;
    }
    res.writeHead(200, {
      ...serveHeaders({}, "text/event-stream"),
      "cache-control": "no-cache",
    });
    const set = ctx.listeners.get(sessionId) ?? new Set<ServerResponse>();
    set.add(res);
    ctx.listeners.set(sessionId, set);
    const remove = (): void => {
      set.delete(res);
    };
    req.on("close", remove);
    res.on("close", remove);
    flushStandalone(ctx, sessionId);
    return;
  }
  const upstream = ctx.upstream;
  if (upstream === undefined) {
    throw new McpProxyError("Streamable HTTP record mode requires upstream");
  }
  const sessionId = ctx.store.sessionForHttp(httpRequest);
  const controller = new AbortController();
  req.on("close", () => {
    controller.abort();
  });
  try {
    const upstreamResponse = await fetch(targetUrl(upstream, httpRequest.url), {
      method: "GET",
      headers: upstreamHeaders(ctx, httpRequest.headers),
      redirect: "manual",
      signal: controller.signal,
    });
    const responseHeaders = headersFromFetch(upstreamResponse.headers);
    const contentType = upstreamResponse.headers.get("content-type") ?? "";
    res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders, contentType || undefined));
    if (!contentType.includes("text/event-stream") || upstreamResponse.body === null) {
      res.end(Buffer.from(await upstreamResponse.arrayBuffer()));
      return;
    }
    const envelope: HttpEnvelope = {
      request: httpRequest,
      response: { status: upstreamResponse.status, headers: responseHeaders },
    };
    await pumpSse(upstreamResponse.body, res, (data) => {
      const wire = parseWireText(data);
      if (wire !== undefined) {
        ctx.store.noteServer({ wire, http: envelope, sessionId });
      }
    });
  } catch (error) {
    if (controller.signal.aborted || res.headersSent) {
      res.end();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    writeJson(res, 502, syntheticError(null, message));
  }
}

async function handleDelete(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: HttpContext,
  httpRequest: LiveHttpRequest,
): Promise<void> {
  if (ctx.store.servesFromCassette || ctx.upstream === undefined) {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  const upstreamResponse = await fetch(targetUrl(ctx.upstream, httpRequest.url), {
    method: "DELETE",
    headers: upstreamHeaders(ctx, httpRequest.headers),
    redirect: "manual",
  });
  const responseHeaders = headersFromFetch(upstreamResponse.headers);
  res.writeHead(upstreamResponse.status, serveHeaders(responseHeaders));
  res.end(Buffer.from(await upstreamResponse.arrayBuffer()));
}

function flushStandalone(ctx: HttpContext, sessionId: string): void {
  const streams = ctx.listeners.get(sessionId);
  if (streams === undefined || streams.size === 0) {
    return;
  }
  const frames = ctx.store.takeStandalone(sessionId);
  for (const message of frames) {
    const chunk = formatSseMessage(message.json);
    for (const stream of streams) {
      if (!stream.writableEnded) {
        stream.write(chunk);
      }
    }
  }
}

async function pumpSse(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  onData: (data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser((event) => {
    onData(event.data);
  });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const text = decoder.decode(value, { stream: true });
      res.write(text);
      parser.push(text);
    }
    parser.end();
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
}

function liveRequest(req: IncomingMessage, ctx: HttpContext): LiveHttpRequest {
  const host = typeof req.headers.host === "string" ? req.headers.host : `${ctx.host}:${ctx.port}`;
  return {
    method: req.method ?? "GET",
    url: `http://${host}${req.url ?? ctx.path}`,
    headers: headersFromRaw(req.rawHeaders),
  };
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, serveHeaders({ "content-type": "application/json" }, "application/json"));
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buffer.length;
    if (size > BODY_LIMIT) {
      throw new McpProxyError("MCP HTTP body exceeds 8MB");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function upstreamHeaders(ctx: HttpContext, client: Record<string, string>): Record<string, string> {
  return forwardRequestHeaders({ ...ctx.upstreamHeaders, ...client });
}

function targetUrl(upstream: URL, clientUrl: string): string {
  const incoming = new URL(clientUrl, "http://localhost");
  const target = new URL(upstream.href);
  if (incoming.search.length > 0 && target.search.length === 0) {
    target.search = incoming.search;
  }
  return target.toString();
}

function requestId(wire: WireMessage): JsonRpcId | null {
  switch (wire.type) {
    case "request":
      return wire.message.id;
    case "notification":
      return null;
    case "response":
      return wire.message.id;
    default:
      return assertNeverWire(wire);
  }
}

function assertNeverWire(wire: never): never {
  throw new McpProxyError(`Unexpected wire message ${JSON.stringify(wire)}`);
}

function startTimeout(timeoutMs: number | undefined, controller: AbortController): NodeJS.Timeout | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  return setTimeout(() => {
    controller.abort(timeoutReason());
  }, timeoutMs);
}

function timeoutReason(): unknown {
  const error = new Error("MCP upstream request timed out");
  error.name = "TimeoutError";
  return error;
}

function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "TimeoutError") {
    return true;
  }
  const cause = "cause" in error ? error.cause : undefined;
  return cause instanceof Error && cause.name === "TimeoutError";
}

function addressPort(server: Server): number | undefined {
  const address = server.address();
  if (address !== null && typeof address !== "string") {
    return address.port;
  }
  return undefined;
}

function listenAddress(server: Server, path: string): { host: string; port: number; url: string } {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new McpProxyError("HTTP proxy did not bind a TCP port");
  }
  const host = address.address === "::" ? "127.0.0.1" : address.address;
  return { host, port: address.port, url: `http://${host}:${address.port}${path}` };
}
