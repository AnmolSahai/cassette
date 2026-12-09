import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { LLM_PRELOAD_SPECIFIER, startLlmProxy, type LlmProxyOptions } from "agent-cassette-llm-proxy";
import { startMcpProxy, type McpProxyOptions } from "agent-cassette-mcp-proxy";

export interface ProxyHandle {
  url: string;
  port: number;
  close(): Promise<void>;
  consumed(): readonly number[];
}

const require = createRequire(import.meta.url);

/** Absolute path of `agent-cassette-llm-proxy/preload`. The package must be built first. */
export function llmPreloadPath(): string {
  return require.resolve(LLM_PRELOAD_SPECIFIER);
}

/**
 * Starts the real LLM and MCP proxies.
 *
 * Both receive the same cassette sink, so LLM and MCP frames stay ordered in
 * one file. The LLM proxy rewrites loopback URLs to the provider origin before
 * `recordInteraction` / `assertMatch`. The MCP proxy matches on the cassette
 * session id (`mcp-1` by default), not the live `Mcp-Session-Id`.
 *
 * STDIO has no listen port of its own. This wraps it in a TCP bridge so
 * `cassette mcp-bridge` can attach.
 */
export async function startWiredProxies(input: {
  llm?: LlmProxyOptions;
  mcp: McpProxyOptions;
}): Promise<{ llm: ProxyHandle; mcp: ProxyHandle }> {
  const llm = input.llm === undefined ? idleLlmHandle() : await startRealLlm(input.llm);
  try {
    const mcp = await startRealMcp(input.mcp);
    return { llm, mcp };
  } catch (error) {
    await llm.close();
    throw error;
  }
}

async function startRealLlm(options: LlmProxyOptions): Promise<ProxyHandle> {
  const proxy = await startLlmProxy(options);
  return {
    url: proxy.url,
    port: proxy.port,
    close: () => proxy.close(),
    consumed: () => proxy.session.getConsumedSeqs(),
  };
}

async function startRealMcp(options: McpProxyOptions): Promise<ProxyHandle> {
  if (options.transport === "stdio") {
    return startStdioBridge(options);
  }
  const handle = await startMcpProxy(options);
  const port = handle.address?.port;
  const url = handle.url;
  if (port === undefined || url === undefined) {
    await handle.stop();
    throw new Error("MCP HTTP proxy did not bind a TCP port");
  }
  return {
    url,
    port,
    close: () => handle.stop(),
    consumed: () => handle.getConsumedSeqs(),
  };
}

async function startStdioBridge(options: McpProxyOptions): Promise<ProxyHandle> {
  const input = new PassThrough();
  const output = new PassThrough();
  const handle = await startMcpProxy({ ...options, input, output });
  const host = options.listen?.host ?? "127.0.0.1";
  const sockets = new Set<Socket>();
  let attached = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    if (attached) {
      socket.end();
      return;
    }
    attached = true;
    socket.pipe(input, { end: false });
    output.pipe(socket, { end: false });
  });
  await listen(server, options.listen?.port ?? 0, host);
  const address = server.address();
  if (address === null || typeof address === "string") {
    await handle.stop();
    throw new Error("MCP stdio bridge did not bind a TCP port");
  }
  return {
    port: address.port,
    url: `stdio://${host}:${address.port}`,
    consumed: () => handle.getConsumedSeqs(),
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await closeServer(server);
      input.destroy();
      output.destroy();
      await handle.stop();
    },
  };
}

function idleLlmHandle(): ProxyHandle {
  return {
    url: "https://api.openai.com",
    port: 0,
    close: () => Promise.resolve(),
    consumed: () => [],
  };
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
