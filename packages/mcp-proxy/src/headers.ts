const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "te",
  "trailer",
]);

export function headersFromRaw(raw: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (let index = 0; index < raw.length; index += 2) {
    const key = raw[index];
    const value = raw[index + 1];
    if (key === undefined || value === undefined) {
      continue;
    }
    const existing = headers[key];
    headers[key] = existing === undefined ? value : `${existing}, ${value}`;
  }
  return headers;
}

export function headersFromNode(source: NodeJS.Dict<string | string[] | undefined>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) {
      continue;
    }
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

export function headersFromFetch(source: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  source.forEach((value, key) => {
    const existing = headers[key];
    headers[key] = existing === undefined ? value : `${existing}, ${value}`;
  });
  return headers;
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

/** Headers suitable to send upstream. Fetch sets Host. The cassette still stores the raw client headers. */
export function forwardRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) {
      continue;
    }
    forwarded[key] = value;
  }
  return forwarded;
}

export function serveHeaders(headers: Record<string, string>, contentType?: string): Record<string, string> {
  const served: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) {
      continue;
    }
    served[key] = value;
  }
  if (contentType !== undefined && headerValue(served, "content-type") === undefined) {
    served["content-type"] = contentType;
  }
  return { ...served, ...corsHeaders() };
}

export function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "Mcp-Session-Id, MCP-Protocol-Version",
  };
}
