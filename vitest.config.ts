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
      "cassette-core": `${root}packages/core/src/index.ts`,
      "cassette-cli": `${root}packages/cli/src/index.ts`,
      "cassette-llm-proxy": `${root}packages/llm-proxy/src/index.ts`,
      "cassette-mcp-proxy": `${root}packages/mcp-proxy/src/index.ts`,
      "cassette-vitest": `${root}packages/vitest/src/index.ts`,
      "cassette-mcp-server": `${root}packages/mcp-server/src/index.ts`,
    },
  },
});
