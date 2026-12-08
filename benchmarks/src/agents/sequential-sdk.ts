import { runStdio } from "./anthropic-mcp.js";

const prompt = `Call sequentialthinking exactly twice, in this order, and do not call any other tool.
1. thought "one", thoughtNumber 1, totalThoughts 2, nextThoughtNeeded true
2. thought "two", thoughtNumber 2, totalThoughts 2, nextThoughtNeeded false
After both tool results, reply with exactly this line and nothing else:
FINAL two`;

await runStdio(["sequentialthinking"], prompt);
