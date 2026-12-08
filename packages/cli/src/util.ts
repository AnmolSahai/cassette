export function assertNever(value: never, message = "Unexpected value"): never {
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  throw new Error(`${message}: ${rendered}`);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
