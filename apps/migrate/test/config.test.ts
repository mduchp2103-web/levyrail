// Configuration and role rules of the migration job, without a database.
import { describe, expect, it } from "vitest";
import {
  type RoleFacts,
  loadMigrateConfig,
  migrateDiagnostic,
  roleProblems,
  scramVerifier,
} from "../src/config.js";

const ok = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
const refusal = (env: Record<string, string | undefined>): string => {
  try {
    loadMigrateConfig(env);
    return "no error";
  } catch (e) {
    return migrateDiagnostic(e);
  }
};

describe("migration job configuration", () => {
  it("refuses a bad environment, naming the variable and never a value", () => {
    const bad: [Record<string, string | undefined>, RegExp][] = [
      [{ ...ok, MIGRATION_DATABASE_URL: undefined }, /MIGRATION_DATABASE_URL/],
      [{ ...ok, DATABASE_URL: "postgres://r:pw-canary@h/d" }, /DATABASE_URL must not be set/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE: 'x"; drop role y; --' }, /LEVYRAIL_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE: "levyrail_app" }, /LEVYRAIL_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE_PASSWORD: "canary-short" }, /LEVYRAIL_RUNTIME_ROLE_PASSWORD/],
      [
        { ...ok, LEVYRAIL_RUNTIME_ROLE_PASSWORD: "canary with spaces and 24 chars long" },
        /LEVYRAIL_RUNTIME_ROLE_PASSWORD/,
      ],
      [{ ...ok, LEVYRAIL_ENV: "prod" }, /LEVYRAIL_ENV/],
    ];
    for (const [env, pattern] of bad) {
      expect(refusal(env)).toMatch(pattern);
      expect(refusal(env)).not.toMatch(/canary/);
    }
    expect(refusal(ok)).toBe("no error");
  });

  // Spec LEV-005 §1.4: each forbidden variable, set to a value and set but empty.
  for (const name of [
    "LEVYRAIL_DEV_PRIVATE_HOSTS",
    "NODE_EXTRA_CA_CERTS",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
  ])
    for (const mode of ["production", "staging", undefined])
      for (const value of ["canary-value", ""])
        it(`${name}=${JSON.stringify(value)} with LEVYRAIL_ENV=${String(mode)} → refuse`, () => {
          const text = refusal({ ...ok, LEVYRAIL_ENV: mode, [name]: value });
          expect(text).toContain(name);
          expect(text).not.toMatch(/canary/);
        });

  it("development accepts the development variables", () => {
    expect(refusal({ ...ok, LEVYRAIL_ENV: "development", ANTHROPIC_BASE_URL: "x" })).toBe(
      "no error",
    );
  });

  it("an unexpected error prints a fixed line", () => {
    expect(migrateDiagnostic(new Error("connect postgres://o:pw-canary@h/d"))).not.toMatch(
      /canary/,
    );
  });
});

describe("SCRAM verifier", () => {
  it("has PostgreSQL's stored form, never contains the password, and is salted", () => {
    const password = "pw-canary-0123456789abcdef";
    const v = scramVerifier(password);
    expect(v).toMatch(
      /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/,
    );
    expect(v).not.toContain(password);
    expect(scramVerifier(password)).not.toBe(v);
    const salt = Buffer.alloc(16, 1);
    expect(scramVerifier(password, salt)).toBe(scramVerifier(password, salt));
  });
});

describe("role rules (spec LEV-005 §1.3)", () => {
  const base: RoleFacts = {
    rolcanlogin: false,
    rolsuper: false,
    rolbypassrls: false,
    rolcreaterole: false,
    rolcreatedb: false,
    rolreplication: false,
    rolinherit: true,
    groups: [],
    admin_groups: "0",
    settings: [],
    owned: "0",
    direct_privileges: "0",
  };
  const login: RoleFacts = {
    ...base,
    rolcanlogin: true,
    rolinherit: false,
    groups: ["levyrail_app"],
    settings: ["0:role=levyrail_app"],
  };

  it("a correct pair has no problem", () => {
    expect(roleProblems("rt", login, base)).toEqual([]);
  });

  it("every excess power of the login role is a problem", () => {
    const cases: [Partial<RoleFacts>, RegExp][] = [
      [{ rolsuper: true }, /superuser/],
      [{ rolbypassrls: true }, /BYPASSRLS/],
      [{ rolcreaterole: true }, /CREATEROLE/],
      [{ rolcreatedb: true }, /CREATEDB/],
      [{ rolreplication: true }, /REPLICATION/],
      [{ rolinherit: true }, /NOINHERIT/],
      [{ rolcanlogin: false }, /cannot log in/],
      [{ groups: ["levyrail_app", "pg_read_all_data"] }, /member of levyrail_app only/],
      [{ groups: [] }, /member of levyrail_app only/],
      [{ admin_groups: "1" }, /ADMIN OPTION/],
      [{ owned: "1" }, /owns database objects/],
      [{ direct_privileges: "2" }, /has direct privileges/],
      [{ settings: [] }, /single setting/],
      [{ settings: ["0:role=levyrail_app", "16384:role=owner"] }, /single setting/],
      [{ settings: ["0:role=owner"] }, /single setting/],
    ];
    for (const [change, pattern] of cases)
      expect(roleProblems("rt", { ...login, ...change }, base).join("; ")).toMatch(pattern);
  });

  it("the group role the session really acts as is checked too", () => {
    const cases: [Partial<RoleFacts>, RegExp][] = [
      [{ rolbypassrls: true }, /role levyrail_app has BYPASSRLS/],
      [{ rolsuper: true }, /role levyrail_app is superuser/],
      [{ rolcreaterole: true }, /role levyrail_app has CREATEROLE/],
      [{ rolcanlogin: true }, /role levyrail_app can log in/],
      [{ groups: ["pg_read_all_data"] }, /role levyrail_app is a member of another role/],
      [{ owned: "3" }, /role levyrail_app owns database objects/],
      [{ settings: ["0:row_security=off"] }, /role levyrail_app has role settings/],
    ];
    for (const [change, pattern] of cases)
      expect(roleProblems("rt", login, { ...base, ...change }).join("; ")).toMatch(pattern);
  });
});
