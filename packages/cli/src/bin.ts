#!/usr/bin/env node
import { runCli } from "./index.js";

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());

const result = await runCli(process.argv.slice(2), { stream: true, signal: controller.signal });
process.exit(result.exitCode);
