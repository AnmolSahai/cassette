/** Newline-delimited JSON reader. MCP STDIO messages do not contain embedded newlines. */
export function createLineReader(onLine: (line: string) => void): {
  push(chunk: Buffer | string): void;
  end(): void;
} {
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  const drain = (last: boolean): void => {
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        onLine(line);
      }
      newline = buffer.indexOf("\n");
    }
    if (last && buffer.length > 0) {
      const line = buffer.replace(/\r$/, "");
      buffer = "";
      if (line.length > 0) {
        onLine(line);
      }
    }
  };
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      drain(false);
    },
    end() {
      buffer += decoder.decode();
      drain(true);
    },
  };
}
