import { describe, expect, it } from "vitest";

import { REDACTED } from "./constants.js";
import {
  combineRedactionRules,
  createCassette,
  defaultRedactionRules,
  recordInteraction,
  redact,
  serializeCassette,
  type RedactionRule,
} from "./index.js";
import { OPENAI_KEY, llmDraft, mcpDraft } from "./test-helpers.js";

const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const GITHUB_KEY = `ghp_${"a".repeat(20)}`;
const SLACK_KEY = "xoxb-1234567890-abcdefghij";
const NPM_KEY = `npm_${"b".repeat(20)}`;
const PEM = "-----BEGIN PRIVATE KEY-----\nMIIEsecret\n-----END PRIVATE KEY-----";

describe("redaction", () => {
  it("redacts auth headers, secret body keys, url userinfo, and query secrets", () => {
    const input = {
      request: {
        headers: {
          authorization: `Bearer ${OPENAI_KEY}`,
          "x-api-key": "another-secret",
          "content-type": "application/json",
          "x-request-id": "req-1",
        },
        url: "https://user:s3cret@api.example.com/v1?b=2&token=supersecret&a=1#frag",
        body: {
          apiKey: "k",
          access_token: "t",
          nested: { password: "p" },
          tokenCount: 3,
          keyboard: "ok",
          note: `see ${OPENAI_KEY} and ${AWS_KEY} and ${GITHUB_KEY} and ${SLACK_KEY} and ${NPM_KEY} and ${PEM}`,
        },
      },
    };
    const snapshot = structuredClone(input);
    const result = redact(input);

    expect(input).toEqual(snapshot);
    expect(result.value).toEqual({
      request: {
        headers: {
          authorization: REDACTED,
          "x-api-key": REDACTED,
          "content-type": "application/json",
          "x-request-id": "req-1",
        },
        url: `https://REDACTED@api.example.com/v1?b=2&token=${REDACTED}&a=1`,
        body: {
          apiKey: REDACTED,
          access_token: REDACTED,
          nested: { password: REDACTED },
          tokenCount: 3,
          keyboard: "ok",
          note: `see ${REDACTED} and ${REDACTED} and ${REDACTED} and ${REDACTED} and ${REDACTED} and ${REDACTED}`,
        },
      },
    });
    expect(result.redactions.map((mark) => `${mark.redactor} ${mark.path}`)).toEqual(
      expect.arrayContaining([
        "sensitive-headers request.headers.authorization",
        "sensitive-headers request.headers.x-api-key",
        "sensitive-url request.url",
        "sensitive-keys request.body.apiKey",
        "sensitive-keys request.body.nested.password",
        "secret-patterns request.body.note",
      ]),
    );
  });

  it("is idempotent and leaves short sk- prefixes alone", () => {
    const once = redact({ text: `prefix sk-short suffix Bearer tiny ${OPENAI_KEY}` });
    const twice = redact(once.value);
    expect(twice.value).toEqual(once.value);
    expect(twice.redactions).toEqual([]);
    expect(once.value).toEqual({ text: `prefix sk-short suffix Bearer tiny ${REDACTED}` });
  });

  it("lets callers prepend or replace rules", () => {
    const hideSsn: RedactionRule = {
      id: "ssn",
      apply(visit) {
        if (visit.key === "ssn") {
          return REDACTED;
        }
        return undefined;
      },
    };
    const wipeNested: RedactionRule = {
      id: "wipe-nested",
      apply(visit) {
        if (visit.key === "nested") {
          return REDACTED;
        }
        return undefined;
      },
    };

    expect(redact({ ssn: "123-45-6789", authorization: "raw" }, [hideSsn]).value).toEqual({
      ssn: REDACTED,
      authorization: "raw",
    });
    const combined = redact(
      { ssn: "123-45-6789", nested: { token: "sekret" } },
      combineRedactionRules([hideSsn, wipeNested], defaultRedactionRules),
    );
    expect(combined.value).toEqual({ ssn: REDACTED, nested: REDACTED });
    expect(combined.redactions).toEqual([
      { path: "ssn", redactor: "ssn" },
      { path: "nested", redactor: "wipe-nested" },
    ]);
  });

  it("strips secrets before a cassette is written and keeps ordinary tool arguments", () => {
    const cassette = [llmDraft(), mcpDraft()].reduce(
      (current, draft) => recordInteraction(current, draft),
      createCassette("secrets"),
    );
    const text = serializeCassette(cassette);
    expect(text).not.toContain(OPENAI_KEY);
    expect(text).toContain('"path": "notes.txt"');
    expect(text).toContain('"authorization": "[REDACTED]"');
    const llm = cassette.interactions[0];
    if (llm === undefined || llm.kind !== "llm") {
      throw new Error("expected an llm frame");
    }
    expect(llm.request.headers["authorization"]).toBe(REDACTED);
    expect(llm.redactions).toEqual([
      { path: "request.headers.authorization", redactor: "sensitive-headers" },
    ]);
  });
});
