import { createHash } from "node:crypto";

import { canonicalize } from "./canonicalJson.js";
import { HASH_ALGORITHM } from "./constants.js";

export function sha256Hex(text: string): string {
  return createHash(HASH_ALGORITHM).update(text, "utf8").digest("hex");
}

/** Hash canonical JSON. The stored form is `sha256:` plus lowercase hex. */
export function hashMatchMaterial(material: unknown): string {
  return `${HASH_ALGORITHM}:${sha256Hex(canonicalize(material))}`;
}

/**
 * Chain hash for one session. The first frame hashes its input hash alone.
 * Each later frame hashes the previous chain hash, a newline, and its input hash.
 */
export function computeChainHash(previous: string | undefined, inputHash: string): string {
  const payload = previous === undefined ? inputHash : `${previous}\n${inputHash}`;
  return `${HASH_ALGORITHM}:${sha256Hex(payload)}`;
}
