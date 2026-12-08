import { assertNever } from "./assertNever.js";
import { McpProxyError } from "./errors.js";
import { startHttpProxy } from "./http.js";
import type { McpProxyHandle, McpProxyOptions } from "./options.js";
import { startStdioProxy, storeOptions } from "./stdio.js";
import { CassetteStore } from "./store.js";

export { McpProxyError } from "./errors.js";
export { MCP_PROXY_PATH } from "./options.js";
export type { McpProxyHandle, McpProxyListen, McpProxyOptions } from "./options.js";

/**
 * Start a transparent MCP record/replay proxy.
 *
 * STDIO sits on `input`/`output` (or the process pipes) and, in record mode,
 * spawns `command`. Streamable HTTP listens on `listen` and, in record mode,
 * forwards to `upstream`. Replay modes answer from the cassette and do not
 * start a server. `stopMcpProxy` shuts the proxy down.
 */
export async function startMcpProxy(options: McpProxyOptions): Promise<McpProxyHandle> {
  validate(options);
  const store = await CassetteStore.open(storeOptions(options, options.transport));
  switch (options.transport) {
    case "stdio":
      return startStdioProxy(options, store);
    case "streamable-http":
      return startHttpProxy(options, store);
    default:
      return assertNever(options.transport);
  }
}

/** Stop a proxy started with `startMcpProxy`. Idempotent. */
export async function stopMcpProxy(handle: McpProxyHandle): Promise<void> {
  await handle.stop();
}

function validate(options: McpProxyOptions): void {
  switch (options.mode) {
    case "record":
    case "replay-strict":
    case "replay-hybrid":
      break;
    default:
      assertNever(options.mode);
  }
  switch (options.transport) {
    case "stdio":
      if (options.mode === "record" && (options.command === undefined || options.command.length === 0)) {
        throw new McpProxyError("STDIO record mode requires command");
      }
      return;
    case "streamable-http":
      if (options.mode === "record") {
        if (options.upstream === undefined || options.upstream.length === 0) {
          throw new McpProxyError("Streamable HTTP record mode requires upstream");
        }
        let url: URL;
        try {
          url = new URL(options.upstream);
        } catch (error) {
          throw new McpProxyError(`Invalid upstream URL ${options.upstream}`, { cause: error });
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
          throw new McpProxyError(`Upstream URL must be http or https, got ${url.protocol}`);
        }
      }
      if (options.path !== undefined && !options.path.startsWith("/")) {
        throw new McpProxyError("HTTP path must start with /");
      }
      return;
    default:
      assertNever(options.transport);
  }
}
