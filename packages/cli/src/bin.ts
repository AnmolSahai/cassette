#!/usr/bin/env node
import { runCli } from "./index.js";

const result = runCli(process.argv.slice(2));
if (result.stdout.length > 0) {
  process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
}
if (result.stderr.length > 0) {
  process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
}
process.exit(result.exitCode);
