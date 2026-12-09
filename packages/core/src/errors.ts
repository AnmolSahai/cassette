export class CassetteFormatError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[] = []) {
    const detail = issues.length > 0 ? `\n${issues.map((issue) => `- ${issue}`).join("\n")}` : "";
    super(`${message}${detail}`);
    this.name = "CassetteFormatError";
    this.issues = issues;
  }
}

export interface IntegrityIssue {
  seq: number;
  code: "seq" | "id" | "input-hash" | "chain-hash" | "occurrence" | "sequence";
  message: string;
}

export class CassetteIntegrityError extends Error {
  readonly issues: readonly IntegrityIssue[];

  constructor(issues: readonly IntegrityIssue[]) {
    const detail = issues.map((issue) => `- seq ${issue.seq} ${issue.code}: ${issue.message}`).join("\n");
    super(detail.length > 0 ? `Cassette failed integrity checks\n${detail}` : "Cassette failed integrity checks");
    this.name = "CassetteIntegrityError";
    this.issues = issues;
  }
}

export interface MatchExpectation {
  seq: number;
  inputHash: string;
  summary: string;
}

export class CassetteMismatchError extends Error {
  readonly reason: "diverged" | "not-found" | "exhausted";
  readonly actualHash: string;
  readonly expected: MatchExpectation | undefined;

  constructor(
    message: string,
    reason: "diverged" | "not-found" | "exhausted",
    actualHash: string,
    expected?: MatchExpectation,
  ) {
    super(message);
    this.name = "CassetteMismatchError";
    this.reason = reason;
    this.actualHash = actualHash;
    this.expected = expected;
  }
}
