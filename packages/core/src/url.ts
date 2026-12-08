import { REDACTED, REDACTED_USERINFO } from "./constants.js";

interface QueryPair {
  key: string;
  value: string;
}

interface UrlParts {
  protocol: string;
  hostname: string;
  port: string;
  username: string;
  password: string;
  pathname: string;
  pairs: QueryPair[];
}

export function normalizeUrl(raw: string): string {
  const parts = parseUrl(raw);
  if (parts === undefined) {
    return raw;
  }
  parts.protocol = parts.protocol.toLowerCase();
  parts.hostname = parts.hostname.toLowerCase();
  if (
    (parts.protocol === "https:" && parts.port === "443") ||
    (parts.protocol === "http:" && parts.port === "80")
  ) {
    parts.port = "";
  }
  parts.pairs.sort(comparePairs);
  return renderUrl(parts);
}

export function redactUrlSecrets(raw: string, isSensitiveQuery: (key: string) => boolean): string | undefined {
  const parts = parseUrl(raw);
  if (parts === undefined) {
    return undefined;
  }
  let changed = false;
  const userinfoPresent = parts.username.length > 0 || parts.password.length > 0;
  const userinfoAlreadyRedacted = parts.username === REDACTED_USERINFO && parts.password.length === 0;
  if (userinfoPresent && !userinfoAlreadyRedacted) {
    parts.username = REDACTED_USERINFO;
    parts.password = "";
    changed = true;
  }
  parts.pairs = parts.pairs.map((pair) => {
    if (isSensitiveQuery(pair.key) && pair.value !== REDACTED) {
      changed = true;
      return { key: pair.key, value: REDACTED };
    }
    return pair;
  });
  if (!changed) {
    return undefined;
  }
  return renderUrl(parts);
}

function parseUrl(raw: string): UrlParts | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port,
    username: url.username,
    password: url.password,
    pathname: url.pathname,
    pairs: [...url.searchParams.entries()].map(([key, value]) => ({ key, value })),
  };
}

function renderUrl(parts: UrlParts): string {
  const host = parts.hostname.includes(":") ? `[${parts.hostname}]` : parts.hostname;
  const port = parts.port.length > 0 ? `:${parts.port}` : "";
  let auth = "";
  if (parts.username.length > 0 || parts.password.length > 0) {
    const user = parts.username === REDACTED_USERINFO ? REDACTED_USERINFO : encodeURIComponent(parts.username);
    const password = parts.password.length > 0 ? `:${encodeURIComponent(parts.password)}` : "";
    auth = `${user}${password}@`;
  }
  const query = parts.pairs
    .map((pair) => {
      const value = pair.value === REDACTED ? REDACTED : encodeURIComponent(pair.value);
      return `${encodeURIComponent(pair.key)}=${value}`;
    })
    .join("&");
  const querySuffix = query.length > 0 ? `?${query}` : "";
  return `${parts.protocol}//${auth}${host}${port}${parts.pathname}${querySuffix}`;
}

function comparePairs(left: QueryPair, right: QueryPair): number {
  if (left.key < right.key) {
    return -1;
  }
  if (left.key > right.key) {
    return 1;
  }
  if (left.value < right.value) {
    return -1;
  }
  if (left.value > right.value) {
    return 1;
  }
  return 0;
}
