export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

/** Incremental SSE block parser. Events are separated by a blank line. */
export function createSseParser(onEvent: (event: SseEvent) => void): {
  push(chunk: string): void;
  end(): void;
} {
  let buffer = "";
  const drain = (last: boolean): void => {
    const normalized = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    buffer = normalized;
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      emit(block, onEvent);
      boundary = buffer.indexOf("\n\n");
    }
    if (last && buffer.trim().length > 0) {
      emit(buffer, onEvent);
      buffer = "";
    }
  };
  return {
    push(chunk) {
      buffer += chunk;
      drain(false);
    },
    end() {
      drain(true);
    },
  };
}

export function formatSseMessage(json: string, id?: string): string {
  const lines = json.split("\n").map((line) => `data: ${line}`);
  const prefix = id !== undefined ? `id: ${id}\n` : "";
  return `${prefix}event: message\n${lines.join("\n")}\n\n`;
}

function emit(block: string, onEvent: (event: SseEvent) => void): void {
  let event = "message";
  let id: string | undefined;
  const data: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const rest = separator === -1 ? "" : line.slice(separator + 1);
    const value = rest.startsWith(" ") ? rest.slice(1) : rest;
    switch (field) {
      case "event":
        event = value;
        break;
      case "data":
        data.push(value);
        break;
      case "id":
        id = value;
        break;
      default:
        break;
    }
  }
  if (data.length === 0) {
    return;
  }
  const parsed: SseEvent = { event, data: data.join("\n") };
  if (id !== undefined) {
    parsed.id = id;
  }
  onEvent(parsed);
}
