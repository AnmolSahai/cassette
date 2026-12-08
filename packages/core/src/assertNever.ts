export function assertNever(value: never, message = "Unexpected value"): never {
  const rendered = typeof value === "string" ? value : JSON.stringify(value);
  throw new Error(`${message}: ${rendered}`);
}
