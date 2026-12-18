import { createHash } from "node:crypto";
import { jcs } from "./jcs.js";
import { type Problem, problem } from "./problem.js";

/**
 * `Idempotency-Key` (draft-ietf-httpapi-idempotency-key-header-08): an RFC 9651 Item whose
 * value is a String, i.e. double-quoted printable ASCII with `\"` and `\\` escapes.
 */
export function parseIdempotencyKey(
  header: string | null | undefined,
): { ok: true; key: string } | { ok: false; problem: Problem } {
  if (header === null || header === undefined || header.trim() === "") {
    return { ok: false, problem: problem("idempotency_key_missing") };
  }
  const m = /^"((?:[\x20\x21\x23-\x5B\x5D-\x7E]|\\["\\])*)"$/.exec(header.trim());
  const key = m?.[1]?.replace(/\\(["\\])/g, "$1");
  if (key === undefined || key.length === 0 || key.length > 255) {
    return {
      ok: false,
      problem: problem("validation_failed", {
        errors: [
          {
            path: "header.Idempotency-Key",
            message: "must be a quoted string of 1-255 printable ASCII characters",
          },
        ],
      }),
    };
  }
  return { ok: true, key };
}

/**
 * `Idempotency-Key` sent with an **agent key** (ADR-020 §2.1, api-spec §1.6): as
 * {@link parseIdempotencyKey}, and a key that starts with `user:` is `400 validation_failed`. That
 * prefix is reserved for keys sent by a person, which Levyrail stores as `user:<user id>:<key>`, so
 * an agent cannot reach a person's namespace. The match is exact and case-sensitive.
 */
export function parseAgentIdempotencyKey(
  header: string | null | undefined,
): { ok: true; key: string } | { ok: false; problem: Problem } {
  const parsed = parseIdempotencyKey(header);
  if (parsed.ok && parsed.key.startsWith("user:")) {
    return {
      ok: false,
      problem: problem("validation_failed", {
        detail: "An agent's Idempotency-Key must not start with user:.",
        errors: [
          {
            path: "header.Idempotency-Key",
            message: "must not start with user: (reserved for keys sent by a person)",
          },
        ],
      }),
    };
  }
  return parsed;
}

/** sha256 (hex) of the JCS of `{ method, path, body }`: key order in the body does not matter. */
export function requestFingerprint(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(jcs({ method: method.toUpperCase(), path, body: body ?? null }), "utf8")
    .digest("hex");
}

export interface StoredIdempotentRequest {
  readonly fingerprint: string;
  readonly state: "in_flight" | "completed";
}

export type IdempotencyOutcome =
  | { outcome: "replay" }
  | { outcome: "mismatch"; problem: Problem }
  | { outcome: "in_flight"; problem: Problem };

/** What to do with a request whose key was seen before. */
export function compareIdempotent(
  stored: StoredIdempotentRequest,
  incomingFingerprint: string,
): IdempotencyOutcome {
  if (stored.fingerprint !== incomingFingerprint) {
    return { outcome: "mismatch", problem: problem("idempotency_key_reused") };
  }
  if (stored.state === "in_flight") {
    return { outcome: "in_flight", problem: problem("idempotency_key_in_flight") };
  }
  return { outcome: "replay" };
}
