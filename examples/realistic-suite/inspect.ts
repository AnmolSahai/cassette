import type { Cassette } from "agent-cassette-core";

export function mcpToolCallCount(cassette: Cassette): number {
  let count = 0;
  for (const interaction of cassette.interactions) {
    if (interaction.kind === "mcp" && interaction.direction === "client-to-server" && interaction.message.method === "tools/call") {
      count += 1;
    }
  }
  return count;
}

export function sessionIds(cassette: Cassette): string[] {
  const ids: string[] = [];
  for (const interaction of cassette.interactions) {
    if (interaction.kind === "mcp" && !ids.includes(interaction.session.id)) {
      ids.push(interaction.session.id);
    }
  }
  return ids;
}

/** True when one model response asked for two or more tools. */
export function hasParallelToolUse(cassette: Cassette): boolean {
  for (const interaction of cassette.interactions) {
    if (interaction.kind !== "llm" || !isRecord(interaction.response?.body)) {
      continue;
    }
    const body = interaction.response.body;
    const content = body["content"];
    if (Array.isArray(content)) {
      const uses = content.filter((block) => isRecord(block) && block["type"] === "tool_use");
      if (uses.length >= 2) {
        return true;
      }
    }
    const choices = body["choices"];
    if (!Array.isArray(choices)) {
      continue;
    }
    for (const choice of choices) {
      if (!isRecord(choice) || !isRecord(choice["message"])) {
        continue;
      }
      const calls = choice["message"]["tool_calls"];
      if (Array.isArray(calls) && calls.length >= 2) {
        return true;
      }
    }
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
