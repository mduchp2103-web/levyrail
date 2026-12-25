// §6.7 of the spec names the problem codes of ADR-005 (sign-in, sessions, keys, publication); every
// one is in PROBLEMS with the status and the retry flag the table says (issue #261), so a route
// builds the problem with `problem(code)` and a client reads the same table.
import { readFileSync } from "node:fs";
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";

const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const section = spec.slice(
  spec.indexOf("### 6.7 "),
  spec.indexOf("\n## ", spec.indexOf("### 6.7 ")),
);
const rows = [...section.matchAll(/^\| `([a-z_]+)` *\| (\d{3}) +\| (yes|no) +\|/gm)].map((m) => ({
  code: m[1] as string,
  status: Number(m[2]),
  retryable: m[3] === "yes",
}));

describe("the problem codes of §6.7", () => {
  it("lists the ten codes of ADR-005 and ADR-005b", () => {
    expect(rows.map((r) => r.code)).toEqual([
      "turnstile_failed",
      "invalid_token",
      "invalid_code",
      "ambiguous_credentials",
      "csrf_failed",
      "session_required",
      "account_locked",
      "key_limit_reached",
      "not_publishable",
      "quota_exceeded",
    ]);
  });

  it("are all in PROBLEMS with the status and retry flag of the table", () => {
    const table = PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>;
    for (const r of rows) {
      const def = table[r.code];
      expect(def, r.code).toBeDefined();
      expect({ status: def?.status, retryable: def?.retryable }, r.code).toEqual({
        status: r.status,
        retryable: r.retryable,
      });
    }
  });
});
