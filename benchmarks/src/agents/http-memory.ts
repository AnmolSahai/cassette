import { runHttp } from "./anthropic-mcp.js";

const prompt = `Call create_entities with one entity named "Ada", entityType "person", and observations ["keeps cassettes"].
Then call search_nodes with query "Ada".
Do not call any other tool.
After both tool results, reply with exactly this line and nothing else:
FINAL Ada keeps cassettes`;

await runHttp(["create_entities", "search_nodes"], prompt);
