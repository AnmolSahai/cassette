import { AsyncLocalStorage } from "node:async_hooks"

const upstream = new AsyncLocalStorage<true>()

/** True while the session is calling the real upstream fetch. */
export function isUpstreamFetch(): boolean {
  return upstream.getStore() === true
}

/**
 * Marks the current async flow as an upstream forward so a fetch interceptor
 * does not record its own outbound call.
 */
export function runAsUpstream<T>(fn: () => T): T {
  return upstream.run(true, fn)
}
