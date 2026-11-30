// Issue #192: the development variables are one list, in @levyrail/contracts. The job keeps no
// copy, so a variable added there is refused here too, set to a value and set but empty, for every
// mode except development. Two-tenant data: N/A (configuration only).
import { DEV_ONLY_VARIABLES } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import { loadMigrateConfig, migrateDiagnostic } from "../src/config.js";

const ok = { MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
const refusal = (env: Record<string, string | undefined>): string => {
  try {
    loadMigrateConfig(env);
    return "no error";
  } catch (e) {
    return migrateDiagnostic(e);
  }
};

describe("development variables of the migration job", () => {
  for (const name of DEV_ONLY_VARIABLES)
    for (const mode of ["production", "staging", undefined])
      for (const value of ["canary-value", ""])
        it(`${name}=${JSON.stringify(value)} with LEVYRAIL_ENV=${String(mode)} → refuse`, () => {
          const text = refusal({ ...ok, LEVYRAIL_ENV: mode, [name]: value });
          expect(text).toContain(name);
          expect(text).not.toMatch(/canary/);
        });

  it("development accepts every one of them", () => {
    for (const name of DEV_ONLY_VARIABLES)
      expect(refusal({ ...ok, LEVYRAIL_ENV: "development", [name]: "x" })).toBe("no error");
  });
});
