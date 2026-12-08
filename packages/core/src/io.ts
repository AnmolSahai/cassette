import { readFile, writeFile } from "node:fs/promises";

import { assertIntegrity } from "./integrity.js";
import { parseCassette, parseCassetteValue } from "./parse.js";
import type { Cassette } from "./schema.js";
import { serializeValue } from "./serialize.js";

export interface ReadCassetteOptions {
  /** Recompute match hashes before returning. Defaults to true. */
  verify?: boolean;
}

export function serializeCassette(cassette: Cassette): string {
  const valid = parseCassetteValue(cassette);
  assertIntegrity(valid);
  return serializeValue(valid);
}

export async function writeCassette(path: string, cassette: Cassette): Promise<void> {
  await writeFile(path, serializeCassette(cassette), "utf8");
}

export async function readCassette(path: string, options: ReadCassetteOptions = {}): Promise<Cassette> {
  const cassette = parseCassette(await readFile(path, "utf8"));
  if (options.verify !== false) {
    assertIntegrity(cassette);
  }
  return cassette;
}
