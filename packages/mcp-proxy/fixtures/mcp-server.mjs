/* global Buffer, TextDecoder, URL, console, process, setTimeout */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

/**
 * Tiny MCP server used by agent-cassette-mcp-proxy tests.
 * STDIO is newline-delimited JSON-RPC. HTTP is a single /mcp endpoint.
 * Nested params and results are key-sorted so a cassette round-trip replays
 * the same bytes the record path forwarded.
 */

let serverRpc = 0;
const waiters = new Map();

export function startFakeMcpServer(options = {}) {
  const sessions = new Map();
  const counter = { n: 0 };
  const server = createServer((req, res) => {
    void onHttp(req, res, sessions, counter).catch((error) => {
      console.error(error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
      }
      res.end(String(error instanceof Error ? error.message : error));
    });
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  const port = options.port ?? 0;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("fake MCP server did not bind a port"));
        return;
      }
      resolve({
        port: address.port,
        url: `http://127.0.0.1:${address.port}/mcp`,
        close: () =>
          new Promise((done, fail) => {
            for (const socket of sockets) {
              socket.destroy();
            }
            server.close((error) => {
              if (error) {
                fail(error);
                return;
              }
              done();
            });
          }),
      });
    });
  });
}

let exitOnDie = false;

function startFakeStdioServer() {
  exitOnDie = true;
  const session = { id: "stdio", mode: "a" };
  const reader = createLineReader((line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      writeLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: error instanceof Error ? error.message : "parse error" },
      });
      return;
    }
    if (deliverResponse(session.id, message)) {
      return;
    }
    void dispatch(session, message, (outgoing) => {
      writeLine(outgoing);
    })
      .then((response) => {
        if (response !== undefined) {
          writeLine(response);
        }
      })
      .catch((error) => {
        console.error(error);
      });
  });
  process.stdin.on("data", (chunk) => {
    reader.push(chunk);
  });
  process.stdin.on("end", () => {
    reader.end();
  });
}

async function onHttp(req, res, sessions, counter) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/mcp") {
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.method === "DELETE") {
    const id = sessionHeader(req);
    if (id !== undefined) {
      sessions.delete(id);
    }
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === "GET") {
    const session = sessions.get(sessionHeader(req) ?? "");
    if (session === undefined) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("missing session");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "mcp-session-id": session.id,
    });
    res.write(`event: message\ndata: ${stringifyMessage(notification("notifications/message", { text: "hello-from-get" }))}\n\n`);
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405);
    res.end();
    return;
  }
  const body = await readBody(req);
  let message;
  try {
    message = JSON.parse(body);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(stringifyMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
    return;
  }
  const header = sessionHeader(req);
  if (message.method === "initialize") {
    const session = createSession(sessions, counter);
    const response = await dispatch(session, message, () => {});
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": session.id,
    });
    res.end(response === undefined ? "" : stringifyMessage(response));
    return;
  }
  const session = header === undefined ? undefined : sessions.get(header);
  if (session === undefined) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("missing session");
    return;
  }
  if (deliverResponse(session.id, message)) {
    res.writeHead(202, { "mcp-session-id": session.id });
    res.end();
    return;
  }
  if (message.method === undefined) {
    res.writeHead(202, { "mcp-session-id": session.id });
    res.end();
    return;
  }
  if (streams(message)) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "mcp-session-id": session.id,
    });
    const response = await dispatch(session, message, (outgoing) => {
      res.write(`event: message\ndata: ${stringifyMessage(outgoing)}\n\n`);
    });
    if (response !== undefined) {
      res.write(`event: message\ndata: ${stringifyMessage(response)}\n\n`);
    }
    res.end();
    return;
  }
  const response = await dispatch(session, message, () => {});
  if (response === undefined) {
    res.writeHead(202, { "mcp-session-id": session.id });
    res.end();
    return;
  }
  res.writeHead(200, {
    "content-type": "application/json",
    "mcp-session-id": session.id,
  });
  res.end(stringifyMessage(response));
}

function createSession(sessions, counter) {
  counter.n += 1;
  const id = `sess-live-${counter.n}`;
  const session = { id, mode: "a" };
  sessions.set(id, session);
  return session;
}

function sessionHeader(req) {
  const value = req.headers["mcp-session-id"];
  return typeof value === "string" ? value : undefined;
}

async function dispatch(session, message, emit) {
  if (message.method === "initialize") {
    const params = isRecord(message.params) ? message.params : {};
    const protocolVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        capabilities: { tools: { listChanged: false } },
        protocolVersion,
        serverInfo: { name: "cassette-fake-mcp", version: "0.0.0" },
      },
    };
  }
  if (message.method === "notifications/initialized" || message.method === "notifications/cancelled") {
    return undefined;
  }
  if (message.method === "ping") {
    return { jsonrpc: "2.0", id: message.id, result: {} };
  }
  if (message.method === "tools/list") {
    const params = isRecord(message.params) ? message.params : {};
    return { jsonrpc: "2.0", id: message.id, result: toolsPage(params.cursor) };
  }
  if (message.method === "tools/call") {
    return toolCall(session, message, emit);
  }
  if (message.id === undefined) {
    return undefined;
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } };
}

async function toolCall(session, message, emit) {
  const params = isRecord(message.params) ? message.params : {};
  const name = typeof params.name === "string" ? params.name : "";
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (name === "echo") {
    const delay = typeof args.delayMs === "number" ? args.delayMs : 0;
    if (delay > 0) {
      await sleep(delay);
    }
    return { jsonrpc: "2.0", id: message.id, result: { echo: args } };
  }
  if (name === "set_mode") {
    session.mode = typeof args.mode === "string" ? args.mode : session.mode;
    return { jsonrpc: "2.0", id: message.id, result: { mode: session.mode, ok: true } };
  }
  if (name === "list") {
    return { jsonrpc: "2.0", id: message.id, result: { items: [session.mode] } };
  }
  if (name === "fail") {
    return { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "tool failed" } };
  }
  if (name === "die") {
    if (exitOnDie) {
      process.exit(1);
    }
    return { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "die is stdio-only" } };
  }
  if (name === "progress") {
    emit(notification("notifications/progress", { progress: 1, total: 1 }));
    return { jsonrpc: "2.0", id: message.id, result: { done: true } };
  }
  if (name === "ask") {
    serverRpc += 1;
    const id = `server-${serverRpc}`;
    const response = await new Promise((resolve) => {
      waiters.set(waiterKey(session.id, id), resolve);
      emit({ jsonrpc: "2.0", id, method: "roots/list" });
    });
    const roots = isRecord(response) && "result" in response ? response.result : null;
    return { jsonrpc: "2.0", id: message.id, result: { accepted: true, roots } };
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${name}` } };
}

function toolsPage(cursor) {
  if (cursor === undefined) {
    return { nextCursor: "p2", tools: [{ name: "echo" }, { name: "list" }] };
  }
  if (cursor === "p2") {
    return { tools: [{ name: "fail" }] };
  }
  return { tools: [] };
}

function streams(message) {
  if (message.method !== "tools/call" || !isRecord(message.params)) {
    return false;
  }
  return message.params.name === "progress" || message.params.name === "ask";
}

function notification(method, params) {
  return { jsonrpc: "2.0", method, params };
}

function deliverResponse(sessionId, message) {
  if (!isRecord(message) || message.method !== undefined || message.id === undefined) {
    return false;
  }
  const resolve = waiters.get(waiterKey(sessionId, message.id));
  if (resolve === undefined) {
    return false;
  }
  waiters.delete(waiterKey(sessionId, message.id));
  resolve(message);
  return true;
}

function waiterKey(sessionId, id) {
  return `${sessionId}\0${typeof id}:${String(id)}`;
}

function stringifyMessage(message) {
  const out = {};
  for (const key of Object.keys(message)) {
    out[key] = encodeField(key, message[key]);
  }
  return JSON.stringify(out);
}

function encodeField(key, value) {
  if ((key === "params" || key === "result") && value !== null && typeof value === "object") {
    return sortValue(value);
  }
  if (key === "error" && isRecord(value)) {
    const error = { code: value.code, message: value.message };
    if (value.data !== undefined) {
      error.data = sortValue(value.data);
    }
    return error;
  }
  return value;
}

function sortValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = sortValue(value[key]);
  }
  return sorted;
}

function writeLine(message) {
  process.stdout.write(`${stringifyMessage(message)}\n`);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createLineReader(onLine) {
  const decoder = new TextDecoder();
  let buffer = "";
  const drain = (last) => {
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        onLine(line);
      }
      newline = buffer.indexOf("\n");
    }
    if (last && buffer.length > 0) {
      const line = buffer.replace(/\r$/, "");
      buffer = "";
      if (line.length > 0) {
        onLine(line);
      }
    }
  };
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      drain(false);
    },
    end() {
      buffer += decoder.decode();
      drain(true);
    },
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

const isDirect = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  startFakeStdioServer();
}
