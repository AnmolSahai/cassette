import { readFile } from "node:fs/promises";

const SECRET_PATTERN = /(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

export interface SecretFinding {
  file: string;
  rule: "secret-pattern" | "configured-secret";
}

/**
 * Scan files for live credentials. Findings name the file and the rule, never
 * the secret itself.
 */
export async function findSecrets(files: readonly string[], configured: readonly string[] = []): Promise<SecretFinding[]> {
  const needles = configured.filter((value) => value.length >= 12);
  const findings: SecretFinding[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (needles.some((needle) => text.includes(needle))) {
      findings.push({ file, rule: "configured-secret" });
    }
    SECRET_PATTERN.lastIndex = 0;
    if (SECRET_PATTERN.test(text)) {
      findings.push({ file, rule: "secret-pattern" });
    }
  }
  return findings;
}

export function scrubSecrets(text: string, configured: readonly string[]): string {
  let out = text;
  for (const secret of configured) {
    if (secret.length < 8) {
      continue;
    }
    out = out.split(secret).join("[REDACTED]");
  }
  return out.replace(SECRET_PATTERN, "[REDACTED]");
}
