/* global URL */
import { register } from "node:module";
import { register as registerTsx } from "tsx/esm/api";

// Test and dev entry. Loads TypeScript source so `pnpm test` can spawn the
// server before `pnpm build`. The published bin is dist/bin.js.
registerTsx();
register(new URL("./dev-alias.mjs", import.meta.url), import.meta.url);
await import("./bin.ts");
