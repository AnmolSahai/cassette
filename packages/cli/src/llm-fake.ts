import type { IncomingMessage, ServerResponse } from "node:http";
import type { LlmProxyOptions } from "cassette-llm-proxy";
import type { HttpRequest, Provider } from "cassette-core";

import { forwardHttp, headerRecord, listenHttp, storedHeaders, upstreamUrl, decodeBody, readBody, writeHttp } from "./http.js";
import type { CassetteStore } from "./store.js";
import { errorMessage } from "./util.js";

export async function startFakeLlmProxy(
  options: LlmProxyOptions,
  store: CassetteStore,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const listener = await listenHttp(options.listen.host, options.listen.port, (req, res) => {
    void handle(req, res, store);
  });
  return { url: listener.url, port: listener.port, close: () => listener.close() };
}

async function handle(req: IncomingMessage, res: ServerResponse, store: CassetteStore): Promise<void> {
  try {
    const raw = await readBody(req);
    const headers = headerRecord(req.headers);
    const provider = detectProvider(req.url ?? "/", headers);
    const body = decodeBody(raw, headers["content-type"]);
    const request: HttpRequest = {
      method: req.method ?? "POST",
      url: upstreamUrl(store.origin(provider), req.url),
      headers: storedHeaders(headers),
    };
    if (body !== undefined) {
      request.body = body;
    }
    const outcome = await store.handleLlm(provider, request, () =>
      forwardHttp(store.origin(provider), request.method, req.url, headers, raw),
    );
    writeHttp(res, outcome);
  } catch (error) {
    writeHttp(res, {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { error: { message: errorMessage(error) } },
    });
  }
}

export function detectProvider(url: string, headers: Record<string, string>): Provider {
  if (url.toLowerCase().includes("/v1/messages") || headers["anthropic-version"] !== undefined) {
    return "anthropic";
  }
  return "openai";
}
