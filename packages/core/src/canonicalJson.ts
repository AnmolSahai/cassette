import { CassetteFormatError } from "./errors.js";
import { isPlainObject } from "./plainObject.js";

/** Compact JSON with sorted object keys. This is the hash input, not the file on disk. */
export function canonicalize(value: unknown): string {
  return encode(value);
}

function encode(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CassetteFormatError("Cannot canonicalize a non-finite number");
      }
      if (Object.is(value, -0)) {
        return "0";
      }
      return JSON.stringify(value);
    case "bigint":
    case "symbol":
    case "function":
    case "undefined":
      throw new CassetteFormatError(`Cannot canonicalize ${typeof value}`);
    case "object":
      return encodeObject(value);
    default:
      throw new CassetteFormatError(`Cannot canonicalize ${typeof value}`);
  }
}

function encodeObject(value: object): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => encode(item)).join(",")}]`;
  }
  if (!isPlainObject(value)) {
    const name = value.constructor.name;
    throw new CassetteFormatError(
      `Cannot canonicalize ${name}. Pass JSON values; convert Date and class instances first`,
    );
  }
  const parts: string[] = [];
  for (const key of Object.keys(value).sort(compareString)) {
    const child = value[key];
    if (child === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${encode(child)}`);
  }
  return `{${parts.join(",")}}`;
}

function compareString(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
