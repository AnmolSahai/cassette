import { installLlmPreloadFromEnv } from "./preload-env.js"

/**
 * `node --import agent-cassette-llm-proxy/preload` entry.
 * Reads CASSETTE_PATH, CASSETTE_MODE, and the CASSETTE_UPSTREAM_* variables,
 * then patches global fetch for the rest of the process.
 */
const installed = await installLlmPreloadFromEnv(process.env)

process.on("beforeExit", () => {
  void installed.session.close()
})
