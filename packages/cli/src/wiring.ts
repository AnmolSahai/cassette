import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import type { McpTransport } from "agent-cassette-core";
import { LLM_PRELOAD_SPECIFIER, startLlmProxy, type LlmFaultEvent, type LlmProxyOptions } from "agent-cassette-llm-proxy";
import { startMcpProxy, type McpProxyOptions, type ToolFaultEvent } from "agent-cassette-mcp-proxy";

export interface ReportedFault {
  scope: "tool" | "llm";
  server?: string;
  name: string;
  occurrence: number;
  action: string;
  detail: string;
}

export interface ProxyHandle {
  url: string;
  port: number;
  close(): Promise<void>;
  consumed(): readonly number[];
  faults(): readonly ReportedFault[];
}

export interface McpEndpoint {
  name: string;
  transport: McpTransport;
  port: number;
  url: string;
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
  mcp?: McpProxyOptions;
  mcps?: readonly NamedMcpProxy[];
}): Promise<{ llm: ProxyHandle; mcp: ProxyHandle; endpoints: readonly McpEndpoint[] }> {
  if (input.mcp === undefined && (input.mcps === undefined || input.mcps.length === 0)) {
    throw new Error("startWiredProxies needs an MCP proxy");
  }
  const llm = input.llm === undefined ? idleLlmHandle() : await startRealLlm(input.llm);
  try {
    if (input.mcps !== undefined && input.mcps.length > 0) {
      const started: StartedMcp[] = [];
      try {
        for (const item of input.mcps) {
          const handle = await startRealMcp(item.options);
          started.push({
            name: item.name,
            transport: item.options.transport,
            handle,
          });
        }
      } catch (error) {
        await Promise.all(started.map((item) => item.handle.close()));
        throw error;
      }
      return { llm, mcp: combineMcp(started), endpoints: endpointsOf(started) };
    }
    if (input.mcp === undefined) {
      throw new Error("startWiredProxies needs an MCP proxy");
    }
    const mcp = await startRealMcp(input.mcp);
    return { llm, mcp, endpoints: [] };
  } catch (error) {
    await llm.close();
    throw error;
  }
}

export interface NamedMcpProxy {
  name: string;
  options: McpProxyOptions;
}

interface StartedMcp {
  name: string;
  transport: McpTransport;
  handle: ProxyHandle;
}

async function startRealLlm(options: LlmProxyOptions): Promise<ProxyHandle> {
  const proxy = await startLlmProxy(options);
  return {
    url: proxy.url,
    port: proxy.port,
    close: () => proxy.close(),
    consumed: () => proxy.session.getConsumedSeqs(),
    faults: () => proxy.session.getFaults().map(llmFault),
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
    faults: () => handle.getFaults().map(toolFault),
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
    faults: () => handle.getFaults().map(toolFault),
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
    faults: () => [],
  };
}

function combineMcp(started: readonly StartedMcp[]): ProxyHandle {
  const first = started[0];
  if (first === undefined) {
    throw new Error("startWiredProxies needs an MCP proxy");
  }
  return {
    url: first.handle.url,
    port: first.handle.port,
    consumed: () => started.flatMap((item) => [...item.handle.consumed()]),
    faults: () => started.flatMap((item) => [...item.handle.faults()]),
    close: async () => {
      await Promise.all(started.map((item) => item.handle.close()));
    },
  };
}

function endpointsOf(started: readonly StartedMcp[]): McpEndpoint[] {
  return started.map((item) => ({
    name: item.name,
    transport: item.transport,
    port: item.handle.port,
    url: item.handle.url,
  }));
}

function toolFault(event: ToolFaultEvent): ReportedFault {
  return {
    scope: event.scope,
    ...(event.server !== undefined ? { server: event.server } : {}),
    name: event.name,
    occurrence: event.occurrence,
    action: event.action,
    detail: event.detail,
  };
}

function llmFault(event: LlmFaultEvent): ReportedFault {
  return {
    scope: event.scope,
    name: event.name,
    occurrence: event.occurrence,
    action: event.action,
    detail: event.detail,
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
