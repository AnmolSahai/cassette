import path from "node:path";

const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]s)$/;

/**
 * Zero-config cassette path, relative to `cwd`.
 * A script in the child command wins (`agent.js` → `agent.cassette.json`).
 * Otherwise the directory name is the cassette name.
 */
export function defaultCassetteFile(cwd: string, command: readonly string[]): string {
  const script = [...command].reverse().find((part) => SCRIPT_EXTENSION.test(part));
  if (script !== undefined) {
    const base = path.basename(script).replace(SCRIPT_EXTENSION, "");
    return `${base.length > 0 ? base : "cassette"}.cassette.json`;
  }
  const dir = path.basename(cwd);
  return `${dir.length > 0 ? dir : "cassette"}.cassette.json`;
}

export function cassetteNameFromPath(file: string): string {
  const base = path.basename(file);
  const stripped = base.endsWith(".cassette.json")
    ? base.slice(0, -".cassette.json".length)
    : base.replace(/\.[^.]+$/, "");
  return stripped.length > 0 ? stripped : "cassette";
}

export function resolveCassettePath(
  cwd: string,
  explicit: string | undefined,
  envPath: string | undefined,
  command: readonly string[],
): string {
  if (explicit !== undefined && explicit.length > 0) {
    return path.resolve(cwd, explicit);
  }
  if (envPath !== undefined && envPath.length > 0) {
    return path.resolve(cwd, envPath);
  }
  return path.resolve(cwd, defaultCassetteFile(cwd, command));
}
