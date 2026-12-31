// ADR-034 §3.2, "The answers the routes give": every refusal of the confirmation routes is a problem
// code with the status of that table, and none is retryable but the rate limit.
import { readFileSync } from "node:fs";
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";

const adr = readFileSync(
  new URL("../../docs/adr/ADR-034-recheck-cosign-evidence-pack.md", import.meta.url),
  "utf8",
);
const start = adr.indexOf("**The answers the routes give**");
const table = adr.slice(start, adr.indexOf("**Order of the checks**", start));
const rows = [...table.matchAll(/^\|.*\| `(\d{3}) ([a-z_]+)`[^|]*\|$/gm)].map(
  (m) => [m[2] as string, Number(m[1])] as const,
);

describe("the problem codes of the confirmations (ADR-034 §3.2)", () => {
  it("reads the eight codes and the rate limit from the table", () => {
    expect([...new Set(rows.map(([code]) => code))].sort()).toEqual([
      "already_confirmed",
      "code_invalid",
      "confirmation_email_unchecked",
      "confirmation_request_open",
      "not_agency_member",
      "not_confirmable",
      "not_withdrawable",
      "rate_limited",
      "receipt_version_changed",
    ]);
  });

  it.each(rows)("%s is a %i in PROBLEMS", (code, status) => {
    const problems = PROBLEMS as Record<string, { status: number; retryable: boolean } | undefined>;
    expect(problems[code], code).toMatchObject({ status, retryable: code === "rate_limited" });
  });
});
