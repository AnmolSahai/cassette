import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/src/**/*.test.ts", "examples/**/*.test.ts", "benchmarks/src/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "agent-cassette-core": `${root}packages/core/src/index.ts`,
      "agent-cassette-llm-proxy": `${root}packages/llm-proxy/src/index.ts`,
      "agent-cassette-mcp-proxy": `${root}packages/mcp-proxy/src/index.ts`,
      "agent-cassette-mcp-server": `${root}packages/mcp-server/src/index.ts`,
      "agent-cassette-vitest": `${root}packages/vitest/src/index.ts`,
      "agent-cassette": `${root}packages/cli/src/index.ts`,
    },
  },
});
