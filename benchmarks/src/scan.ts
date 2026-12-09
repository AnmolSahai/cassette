import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { findSecrets } from "./secrets.js";

const roots = [
  "benchmarks/cassettes",
  "benchmarks/results",
  "examples/realistic-suite/cassettes",
  "examples/realistic-suite/results",
];

async function filesIn(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter((name) => name.endsWith(".json")).map((name) => path.join(dir, name));
}

async function main(): Promise<void> {
  const files = (await Promise.all(roots.map((root) => filesIn(root)))).flat();
  if (files.length === 0) {
    throw new Error("No cassette or result JSON files to scan.");
  }
  const configured = [process.env["ANTHROPIC_API_KEY"] ?? "", process.env["OPENAI_API_KEY"] ?? ""].filter(
    (value) => value.length >= 12,
  );
  const findings = await findSecrets(files, configured);
  if (findings.length > 0) {
    const lines = findings.map((finding) => `${finding.file} (${finding.rule})`);
    throw new Error(`Cassettes still contain secrets:\n${lines.join("\n")}`);
  }
  process.stdout.write(`Scanned ${files.length} files; no secrets found.\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
