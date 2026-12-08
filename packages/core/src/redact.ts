import { REDACTED } from "./constants.js";
import { isPlainObject, setOwn } from "./plainObject.js";
import type { RedactionMark } from "./schema.js";
import { redactUrlSecrets } from "./url.js";

export type RedactionLocation = "body" | "header" | "url";

export interface RedactionVisit {
  readonly value: unknown;
  readonly path: readonly string[];
  readonly key: string | undefined;
  readonly location: RedactionLocation;
}

export interface RedactionRule {
  readonly id: string;
  /**
   * Return a replacement to redact this node, or `undefined` to leave it alone.
   * String nodes are offered to every rule. Other nodes stop at the first replacement
   * and are not walked further.
   */
  apply(visit: RedactionVisit): unknown;
}

export interface RedactionResult {
  value: unknown;
  redactions: RedactionMark[];
}

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "cookie",
  "set-cookie",
  "x-auth-token",
  "x-access-token",
  "x-goog-api-key",
  "token",
]);

const SENSITIVE_KEYS = new Set([
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "clientsecret",
  "secret",
  "password",
  "passwd",
  "authorization",
  "authtoken",
  "privatekey",
  "sessiontoken",
  "bearertoken",
  "signature",
  "sig",
]);

export const sensitiveHeaderRule: RedactionRule = {
  id: "sensitive-headers",
  apply(visit) {
    if (visit.location !== "header" || visit.key === undefined) {
      return undefined;
    }
    if (!SENSITIVE_HEADERS.has(visit.key.toLowerCase())) {
      return undefined;
    }
    if (visit.value === REDACTED) {
      return undefined;
    }
    return REDACTED;
  },
};

export const sensitiveKeyRule: RedactionRule = {
  id: "sensitive-keys",
  apply(visit) {
    if (visit.location !== "body" || visit.key === undefined) {
      return undefined;
    }
    if (!SENSITIVE_KEYS.has(canonicalKey(visit.key))) {
      return undefined;
    }
    if (visit.value === REDACTED) {
      return undefined;
    }
    return REDACTED;
  },
};

export const sensitiveUrlRule: RedactionRule = {
  id: "sensitive-url",
  apply(visit) {
    if (visit.location !== "url" || typeof visit.value !== "string") {
      return undefined;
    }
    return redactUrlSecrets(visit.value, (key) => SENSITIVE_KEYS.has(canonicalKey(key)));
  },
};

export const secretPatternRule: RedactionRule = {
  id: "secret-patterns",
  apply(visit) {
    if (typeof visit.value !== "string") {
      return undefined;
    }
    const next = redactSecretPatterns(visit.value);
    if (next === visit.value) {
      return undefined;
    }
    return next;
  },
};

export const defaultRedactionRules: readonly RedactionRule[] = [
  sensitiveHeaderRule,
  sensitiveKeyRule,
  sensitiveUrlRule,
  secretPatternRule,
];

export function combineRedactionRules(
  ...groups: readonly (readonly RedactionRule[])[]
): readonly RedactionRule[] {
  return groups.flat();
}

export function redact(value: unknown, rules: readonly RedactionRule[] = defaultRedactionRules): RedactionResult {
  const redactions: RedactionMark[] = [];
  const redacted = visit(value, { value, path: [], key: undefined, location: "body" }, rules, redactions);
  return { value: redacted, redactions };
}

function visit(
  value: unknown,
  ctx: RedactionVisit,
  rules: readonly RedactionRule[],
  redactions: RedactionMark[],
): unknown {
  if (typeof value === "string") {
    let current: unknown = value;
    for (const rule of rules) {
      if (typeof current !== "string") {
        break;
      }
      const next = rule.apply({ ...ctx, value: current });
      if (next === undefined || next === current) {
        continue;
      }
      redactions.push({ path: formatPath(ctx.path), redactor: rule.id });
      current = next;
    }
    return current;
  }

  for (const rule of rules) {
    const next = rule.apply({ ...ctx, value });
    if (next !== undefined) {
      redactions.push({ path: formatPath(ctx.path), redactor: rule.id });
      return next;
    }
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const path = [...ctx.path, String(index)];
      return visit(item, { value: item, path, key: String(index), location: childLocation(ctx.location, String(index)) }, rules, redactions);
    });
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const child = value[key];
      const path = [...ctx.path, key];
      const location = childLocation(ctx.location, key);
      setOwn(
        out,
        key,
        visit(child, { value: child, path, key, location }, rules, redactions),
      );
    }
    return out;
  }

  return value;
}

function childLocation(parent: RedactionLocation, key: string): RedactionLocation {
  if (parent === "header") {
    return "header";
  }
  if (key === "headers") {
    return "header";
  }
  if (key === "url") {
    return "url";
  }
  return "body";
}

function formatPath(path: readonly string[]): string {
  return path.join(".");
}

function canonicalKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function redactSecretPatterns(input: string): string {
  let value = input;
  value = value.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    REDACTED,
  );
  value = value.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`);
  value = value.replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g, REDACTED);
  value = value.replace(/(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g, REDACTED);
  value = value.replace(/(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g, REDACTED);
  value = value.replace(/(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g, REDACTED);
  value = value.replace(/(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g, REDACTED);
  value = value.replace(/(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g, REDACTED);
  return value;
}
