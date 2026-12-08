import type { ZodError } from "zod";

import { CassetteFormatError } from "./errors.js";
import { cassetteSchema, type Cassette } from "./schema.js";

export function parseCassette(json: string): Cassette {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid json";
    throw new CassetteFormatError("Cassette is not valid JSON", [message]);
  }
  return parseCassetteValue(raw);
}

export function parseCassetteValue(value: unknown): Cassette {
  const parsed = cassetteSchema.safeParse(value);
  if (!parsed.success) {
    throw new CassetteFormatError("Cassette failed schema validation", formatIssues(parsed.error));
  }
  return parsed.data;
}

function formatIssues(error: ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}
