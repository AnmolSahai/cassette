import { createServer, type IncomingHttpHeaders, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { isPlainObject } from "./util.js";

const DROPPED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
  "accept-encoding",
  "content-encoding",
  "date",
]);

export interface HttpListener {
  port: number;
  url: string;
  close(): Promise<void>;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
}

export function headerRecord(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

export function storedHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!DROPPED_HEADERS.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return out;
}

export function decodeBody(raw: Buffer, contentType: string | undefined): unknown {
  if (raw.length === 0) {
    return undefined;
  }
  const text = raw.toString("utf8");
  const type = contentType ?? "";
  const trimmed = text.trim();
  const json =
    type.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (!json) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export async function readBody(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

export function writeHttp(res: ServerResponse, result: HttpResult): void {
  const payload = encodeBody(result.body);
  const headers: Record<string, string> = { ...result.headers };
  delete headers["content-length"];
  delete headers["transfer-encoding"];
  if (payload.length > 0 && headers["content-type"] === undefined) {
    headers["content-type"] = "application/json; charset=utf-8";
  }
  headers["content-length"] = String(Buffer.byteLength(payload));
  res.writeHead(result.status, headers);
  res.end(payload);
}

export function encodeBody(body: unknown): string {
  if (body === undefined) {
    return "";
  }
  if (typeof body === "string") {
    return body;
  }
  return JSON.stringify(body);
}

export function stripOrigin(origin: string): string {
  return origin.endsWith("/") ? origin.slice(0, -1) : origin;
}

/**
 * Cassettes hash the absolute URL. The listen port changes between runs, so the
 * stored URL is the upstream origin plus the path the client requested.
 */
export function upstreamUrl(origin: string, incoming: string | undefined): string {
  const pathAndQuery = incomingPath(incoming);
  return new URL(pathAndQuery, `${stripOrigin(origin)}/`).toString();
}

export function listenHttp(host: string, port: number, handler: RequestListener): Promise<HttpListener> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      server.on("error", () => undefined);
      const address = server.address();
      if (!isAddress(address)) {
        reject(new Error("HTTP server did not bind a TCP port"));
        return;
      }
      resolve({
        port: address.port,
        url: `http://${host}:${address.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.closeAllConnections();
            server.close((error) => (error ? fail(error) : done()));
          }),
      });
    });
  });
}

export async function forwardHttp(
  origin: string,
  method: string,
  incomingUrl: string | undefined,
  headers: Record<string, string>,
  raw: Buffer,
): Promise<HttpResult> {
  const target = upstreamUrl(origin, incomingUrl);
  const response = await fetch(target, {
    method,
    headers: storedHeaders(headers),
    body: method === "GET" || method === "HEAD" ? undefined : raw,
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (!DROPPED_HEADERS.has(key.toLowerCase())) {
      responseHeaders[key] = value;
    }
  });
  const body = decodeBody(buffer, responseHeaders["content-type"]);
  const result: HttpResult = { status: response.status, headers: responseHeaders };
  if (body !== undefined) {
    result.body = body;
  }
  return result;
}

function incomingPath(incoming: string | undefined): string {
  if (incoming === undefined || incoming.length === 0) {
    return "/";
  }
  if (incoming.startsWith("http://") || incoming.startsWith("https://")) {
    const url = new URL(incoming);
    return `${url.pathname}${url.search}`;
  }
  return incoming;
}

function isAddress(value: string | AddressInfo | null): value is AddressInfo {
  return isPlainObject(value) && typeof value["port"] === "number";
}
