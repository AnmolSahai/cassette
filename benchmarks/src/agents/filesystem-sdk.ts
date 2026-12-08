import { runStdio } from "./anthropic-mcp.js";

const prompt = `Call read_text_file with path "hello.txt", then call read_text_file with path "note.txt".
Do not call any other tool.
After both tool results, reply with exactly this line and nothing else:
FINAL alpha beta`;

await runStdio(["read_text_file"], prompt);
