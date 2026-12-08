import { assertNever } from "./assertNever.js";
import { matchViewOf } from "./material.js";
import type { MatchView } from "./material.js";
import { isPlainObject } from "./plainObject.js";
import type { Direction, Interaction, JsonRpcMessage } from "./schema.js";

export function summarizeInteraction(interaction: Interaction): string {
  return summarizeView(matchViewOf(interaction));
}

export function summarizeView(view: MatchView): string {
  switch (view.kind) {
    case "llm":
      return `llm ${view.provider} ${view.request.method} ${view.request.url}`;
    case "mcp":
      return summarizeMcp(view.direction, view.message);
    case "http":
      return `http ${view.request.method} ${view.request.url}`;
    default:
      return assertNever(view);
  }
}

function summarizeMcp(direction: Direction, message: JsonRpcMessage): string {
  const base = `mcp ${direction} ${message.method}`;
  if (message.method !== "tools/call" || !isPlainObject(message.params)) {
    return base;
  }
  const name = message.params["name"];
  if (typeof name !== "string") {
    return base;
  }
  return `${base} ${name}`;
}
