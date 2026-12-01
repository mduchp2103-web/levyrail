// Issue #435 (LEV-012): the runtime login roles carry a transaction time limit set by the job, so a
// session that holds a transaction open cannot hold a lock (the kill switch waits on one) for ever.
import { describe, expect, it } from "vitest";
import {
  APP_ROLE,
  AUTH_ROLE,
  RUNTIME_LIMITS,
  type RoleFacts,
  limitProblems,
  loginProblems,
} from "../src/config.js";

const login = (settings: string[]): RoleFacts => ({
  rolcanlogin: true,
  rolsuper: false,
  rolbypassrls: false,
  rolcreaterole: false,
  rolcreatedb: false,
  rolreplication: false,
  rolinherit: false,
  groups: [APP_ROLE],
  admin_groups: "0",
  settings,
  owned: "0",
  direct_privileges: "0",
});
const good = [
  `0:role=${APP_ROLE}`,
  "0:idle_in_transaction_session_timeout=15s",
  "0:transaction_timeout=60s",
];

describe("the transaction limits of a login role (#435)", () => {
  it("the limits are 15 s idle and 60 s per transaction", () => {
    expect(RUNTIME_LIMITS).toEqual({
      idle_in_transaction_session_timeout: "15s",
      transaction_timeout: "60s",
    });
  });

  it("a role with the role setting and both limits has no problem, in any order", () => {
    expect(loginProblems("rt", login(good), APP_ROLE)).toEqual([]);
    expect(loginProblems("rt", login([...good].reverse()), APP_ROLE)).toEqual([]);
    expect(limitProblems("rt", login(good))).toEqual([]);
    expect(limitProblems("rt", login([...good].reverse()))).toEqual([]);
  });

  it("a missing limit, a different value or no value at all is a problem that names the limit", () => {
    const cases: [string[], RegExp][] = [
      [[good[0] ?? ""], /idle_in_transaction_session_timeout=15s/],
      [[good[0] ?? "", good[1] ?? ""], /transaction_timeout=60s/],
      [[good[0] ?? "", good[2] ?? ""], /idle_in_transaction_session_timeout=15s/],
      [[...good.slice(0, 2), "0:transaction_timeout=0"], /transaction_timeout=60s/],
      [[good[0] ?? "", "0:idle_in_transaction_session_timeout=1h", good[2] ?? ""], /15s/],
      [[good[0] ?? "", good[1] ?? "", "0:transaction_timeout=61s"], /transaction_timeout=60s/],
    ];
    for (const [settings, pattern] of cases) {
      const found = limitProblems("runtime role rt", login(settings)).join("; ");
      expect([settings, found]).toEqual([settings, expect.stringMatching(pattern)]);
      expect(found).toContain("runtime role rt");
    }
  });

  it("a limit set for one database only is not the limit, and is refused as an extra setting", () => {
    const perDb = [good[0] ?? "", "16384:idle_in_transaction_session_timeout=15s", good[2] ?? ""];
    expect(limitProblems("rt", login(perDb)).join("; ")).toMatch(/idle_in_transaction/);
    expect(loginProblems("rt", login([...good, "16384:transaction_timeout=0"]), APP_ROLE)).toEqual([
      "rt must have the single setting role=levyrail_app for all databases",
    ]);
  });

  it("any other setting is still refused, with or without the limits", () => {
    for (const extra of ["0:statement_timeout=1", "0:row_security=off", "0:lock_timeout=0"]) {
      expect(loginProblems("rt", login([...good, extra]), APP_ROLE).join("; ")).toMatch(
        /single setting role=levyrail_app/,
      );
    }
    expect(
      loginProblems("auth", { ...login(good), groups: [AUTH_ROLE] }, AUTH_ROLE).join(";"),
    ).toMatch(/single setting role=levyrail_auth/);
  });
});
