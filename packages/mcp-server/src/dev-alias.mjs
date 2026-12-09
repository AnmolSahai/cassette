import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const aliases = {
  "agent-cassette-core": path.join(root, "packages/core/src/index.ts"),
  "agent-cassette": path.join(root, "packages/cli/src/index.ts"),
  "agent-cassette-llm-proxy": path.join(root, "packages/llm-proxy/src/index.ts"),
  "agent-cassette-mcp-proxy": path.join(root, "packages/mcp-proxy/src/index.ts"),
  "agent-cassette-vitest": path.join(root, "packages/vitest/src/index.ts"),
};

/**
 * Resolve workspace packages to TypeScript source so a child Node process
 * matches Vitest. Hand the file URL to the next hook so tsx compiles it.
 * Short-circuiting skips that hook, and Node 20 then rejects the .ts URL.
 */
export async function resolve(specifier, context, nextResolve) {
  const target = aliases[specifier];
  if (target !== undefined) {
    return nextResolve(pathToFileURL(target).href, context);
  }
  return nextResolve(specifier, context);
}
