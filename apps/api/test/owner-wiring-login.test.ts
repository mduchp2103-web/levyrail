// ADR-005 §18: the owner's page never uses the login of another role (R7-C7-4 a). A URL whose user is the
// runtime's, the auth's or the migration's of this environment, or a fixed runtime login, switches the
// page off with one line that names the variable and no value; a different login works.
import { describe, expect, it } from "vitest";
import { ownerFromEnv, type OwnerPool } from "../src/owner/wiring.js";

const ID = "0f7a1c2e-6a52-4d3b-9a77-2f1d7e5c9b10";
const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const pool = (): OwnerPool => ({
  query: () => Promise.reject(new Error("unused")),
  on: () => undefined,
});
const base = { LEVYRAIL_OWNER_USER_ID: ID, LEVYRAIL_OWNER_TOTP_SECRET: SECRET };

const run = (env: Record<string, string>) => {
  const lines: string[] = [];
  const deps = ownerFromEnv({ ...base, ...env }, (l) => lines.push(l), pool);
  return { deps, lines };
};

describe("the owner's login is not another role's", () => {
  it("the same user as DATABASE_URL, DATABASE_URL_AUTH or MIGRATION_DATABASE_URL, whatever the password, host or case", () => {
    for (const name of ["DATABASE_URL", "DATABASE_URL_AUTH", "MIGRATION_DATABASE_URL"]) {
      const { deps, lines } = run({
        [name]: "postgres://Svc_User:canary-a@db.internal/levyrail",
        LEVYRAIL_OWNER_DATABASE_URL: "postgres://svc_user:canary-b@other.internal/levyrail",
      });
      expect(deps).toBeUndefined();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("LEVYRAIL_OWNER_DATABASE_URL");
      expect(lines[0]).not.toContain("canary");
      for (const v of ["svc_user", "Svc_User", "db.internal", "other.internal"])
        expect(lines[0]?.toLowerCase()).not.toContain(v.toLowerCase());
    }
  });

  it("a percent-encoded form of the same user is the same user", () => {
    const { deps } = run({
      DATABASE_URL: "postgres://levyrail_x:pw@db/levyrail",
      LEVYRAIL_OWNER_DATABASE_URL: "postgres://levyrail%5Fx:pw@db/levyrail",
    });
    expect(deps).toBeUndefined();
  });

  it("a `user` parameter counts as pg reads it: in the owner's URL, and in the other URLs", () => {
    const viaParameter = run({
      LEVYRAIL_OWNER_DATABASE_URL:
        "postgres://levyrail_owner_read_runtime:p@h/d?user=levyrail_runtime",
    });
    expect(viaParameter.deps).toBeUndefined();
    const inOther = run({
      DATABASE_URL: "postgres://h/d?user=levyrail_owner_read_runtime",
      LEVYRAIL_OWNER_DATABASE_URL: "postgres://levyrail_owner_read_runtime:p@h/d",
    });
    expect(inOther.deps).toBeUndefined();
  });

  it("the database owner's login is refused, and a login that cannot be read is refused", () => {
    expect(run({ LEVYRAIL_OWNER_DATABASE_URL: "postgres://levyrail_owner:p@h/d" }).deps).toBeUndefined(); // prettier-ignore
    const both = run({
      DATABASE_URL: "postgres://custom%zz:p@h/d",
      LEVYRAIL_OWNER_DATABASE_URL: "postgres://custom%zz:p@h/d",
    });
    expect(both.deps).toBeUndefined();
    expect(both.lines).toHaveLength(1);
  });

  it("the fixed runtime logins are refused even when the other URLs are not set", () => {
    for (const user of ["levyrail_runtime", "levyrail_auth_runtime", "levyrail_worker_runtime"]) {
      const { deps, lines } = run({
        LEVYRAIL_OWNER_DATABASE_URL: `postgres://${user}:pw@db/levyrail`,
      });
      expect(deps).toBeUndefined();
      expect(lines[0]).toContain("LEVYRAIL_OWNER_DATABASE_URL");
    }
  });

  it("its own login, beside the others, is taken", () => {
    const { deps, lines } = run({
      DATABASE_URL: "postgres://levyrail_runtime:pw@db/levyrail",
      DATABASE_URL_AUTH: "postgres://levyrail_auth_runtime:pw@db/levyrail",
      LEVYRAIL_OWNER_DATABASE_URL: "postgres://levyrail_owner_read_runtime:pw@db/levyrail",
    });
    expect(deps).toBeDefined();
    expect(lines).toEqual([]);
  });
});
