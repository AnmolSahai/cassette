import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { findSecrets, scrubSecrets } from "./secrets.js";

describe("cassette secret scan", () => {
  it("flags a live key and a sk- pattern without echoing either", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-secrets-"));
    const file = path.join(dir, "run.cassette.json");
    const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    await writeFile(file, `{"authorization":"${key}"}`, "utf8");
    const findings = await findSecrets([file], [key]);
    expect(findings.map((finding) => finding.rule).sort()).toEqual(["configured-secret", "secret-pattern"]);
    expect(JSON.stringify(findings)).not.toContain(key);
    expect(scrubSecrets(`header ${key}`, [key])).toBe("header [REDACTED]");
  });

  it("accepts a redacted cassette", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "cassette-secrets-"));
    const file = path.join(dir, "run.cassette.json");
    await writeFile(file, '{"authorization":"[REDACTED]","text":"hello"}', "utf8");
    expect(await findSecrets([file], ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz"])).toEqual([]);
  });
});
