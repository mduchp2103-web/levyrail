// Issue #307, ADR-001c §4.2: the migration job refuses to start when
// `NODE_TLS_REJECT_UNAUTHORIZED` is present, in every environment and whatever its value.
// Two-tenant data: N/A (configuration only).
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

describe("NODE_TLS_REJECT_UNAUTHORIZED and the migration job", () => {
  for (const mode of ["development", "staging", "production", undefined])
    for (const value of ["0", "1", "", "canary-value"])
      it(`=${JSON.stringify(value)} with LEVYRAIL_ENV=${String(mode)} → refuse`, () => {
        const text = refusal({ ...ok, LEVYRAIL_ENV: mode, NODE_TLS_REJECT_UNAUTHORIZED: value });
        expect(text).toContain("RuntimeEnvError");
        expect(text).toContain("NODE_TLS_REJECT_UNAUTHORIZED");
        expect(text).not.toMatch(/canary/);
      });

  it("the variable is what refuses: without it the same environments are not refused for it", () => {
    for (const mode of ["development", "staging", "production", undefined])
      expect(refusal({ ...ok, LEVYRAIL_ENV: mode })).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
  });
});
