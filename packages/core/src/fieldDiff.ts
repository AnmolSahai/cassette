import { canonicalize } from "./canonicalJson.js";
import { isPlainObject } from "./plainObject.js";

export interface FieldDiff {
  distance: number;
  text: string;
}

interface Leaf {
  path: string;
  expected: unknown;
  actual: unknown;
}

/** Field-level diff. Object keys are sorted. Equal subtrees produce no lines. */
export function diffFields(expected: unknown, actual: unknown): FieldDiff {
  const leaves: Leaf[] = [];
  walk(expected, actual, "", leaves);
  return {
    distance: leaves.length,
    text: leaves.map(formatLeaf).join("\n"),
  };
}

function walk(expected: unknown, actual: unknown, path: string, leaves: Leaf[]): void {
  if (isPlainObject(expected) && isPlainObject(actual)) {
    if (canonicalize(expected) === canonicalize(actual)) {
      return;
    }
    const keys = uniqueSorted([...Object.keys(expected), ...Object.keys(actual)]);
    for (const key of keys) {
      walk(expected[key], actual[key], join(path, key), leaves);
    }
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (canonicalize(expected) === canonicalize(actual)) {
      return;
    }
    const count = Math.max(expected.length, actual.length);
    for (let index = 0; index < count; index += 1) {
      walk(expected[index], actual[index], join(path, String(index)), leaves);
    }
    return;
  }
  if (sameLeaf(expected, actual)) {
    return;
  }
  leaves.push({ path, expected, actual });
}

function sameLeaf(expected: unknown, actual: unknown): boolean {
  if (Object.is(expected, actual)) {
    return true;
  }
  if (expected === undefined || actual === undefined) {
    return false;
  }
  try {
    return canonicalize(expected) === canonicalize(actual);
  } catch {
    return false;
  }
}

function formatLeaf(leaf: Leaf): string {
  const title = leaf.path.length > 0 ? leaf.path : "(root)";
  return `${title}\n  - ${render(leaf.expected)}\n  + ${render(leaf.actual)}`;
}

function render(value: unknown): string {
  if (value === undefined) {
    return "(missing)";
  }
  return canonicalize(value);
}

function join(path: string, key: string): string {
  return path.length === 0 ? key : `${path}.${key}`;
}

function uniqueSorted(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort(compareString);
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
