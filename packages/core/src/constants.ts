/** Stable placeholder written in place of a secret. Redaction is idempotent on this value. */
export const REDACTED = "[REDACTED]";

/**
 * Userinfo is replaced with this token. Brackets would parse as an IPv6 host, so URL
 * userinfo does not use {@link REDACTED}.
 */
export const REDACTED_USERINFO = "REDACTED";

export const CASSETTE_VERSION = 1 as const;

export const CASSETTE_MODES = ["record", "replay-strict", "replay-hybrid"] as const;

export type CassetteMode = (typeof CASSETTE_MODES)[number];

export const HASH_ALGORITHM = "sha256" as const;
