// ADR-015 §2.4 and §2.5, without a database: the configuration of the worker's login role
// (`levyrail_worker_runtime`) and the rules for the group role `levyrail_worker`.
// Two-tenant data: N/A (configuration and role facts only).
import { describe, expect, it } from "vitest";
import {
  AUTH_ROLE,
  type RoleFacts,
  WORKER_ROLE,
  loadMigrateConfig,
  migrateDiagnostic,
  workerGroupProblems,
} from "../src/config.js";

const ok = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
const RT_PW = "runtime-canary-aaaaaaaaaaaa";
const AUTH_PW = "auth-canary-bbbbbbbbbbbbbbbb";
const WORKER_PW = "worker-canary-cccccccccccccc";
const refusal = (env: Record<string, string | undefined>): string => {
  try {
    loadMigrateConfig(env);
    return "no error";
  } catch (e) {
    return migrateDiagnostic(e);
  }
};

describe("worker login role configuration (ADR-015 §2.4)", () => {
  it("is opt-in: with neither variable the job neither creates nor checks it", () => {
    const c = loadMigrateConfig(ok);
    expect(c.workerRuntimeRole).toBeUndefined();
    expect(c.workerRuntimePassword).toBeUndefined();
    expect(c.development).toBe(false);
  });

  it("a password alone selects the default name; a name alone means check only", () => {
    const withPassword = loadMigrateConfig({
      ...ok,
      LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PW,
    });
    expect(withPassword.workerRuntimeRole).toBe("levyrail_worker_runtime");
    expect(withPassword.workerRuntimePassword).toBe(WORKER_PW);
    const checkOnly = loadMigrateConfig({ ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE: "my_worker_login" });
    expect(checkOnly.workerRuntimeRole).toBe("my_worker_login");
    expect(checkOnly.workerRuntimePassword).toBeUndefined();
  });

  it("knows development, and nothing else counts as it", () => {
    expect(loadMigrateConfig({ ...ok, LEVYRAIL_ENV: "development" }).development).toBe(true);
    expect(loadMigrateConfig({ ...ok, LEVYRAIL_ENV: "staging" }).development).toBe(false);
  });

  it("refuses a bad name or password, naming the variable and never a value", () => {
    const bad: [Record<string, string | undefined>, RegExp][] = [
      [
        { ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE: 'x"; drop role y; --' },
        /LEVYRAIL_WORKER_RUNTIME_ROLE/,
      ],
      [{ ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE: "levyrail_app" }, /LEVYRAIL_WORKER_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE: AUTH_ROLE }, /LEVYRAIL_WORKER_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE: WORKER_ROLE }, /LEVYRAIL_WORKER_RUNTIME_ROLE/],
      [
        { ...ok, LEVYRAIL_RUNTIME_ROLE: "same_login", LEVYRAIL_WORKER_RUNTIME_ROLE: "same_login" },
        /LEVYRAIL_WORKER_RUNTIME_ROLE/,
      ],
      [
        {
          ...ok,
          LEVYRAIL_AUTH_RUNTIME_ROLE: "same_login",
          LEVYRAIL_WORKER_RUNTIME_ROLE: "same_login",
        },
        /LEVYRAIL_WORKER_RUNTIME_ROLE/,
      ],
      [
        { ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: "canary-short" },
        /WORKER_RUNTIME_ROLE_PASSWORD/,
      ],
      [
        { ...ok, LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: "canary with spaces and 24 chars long" },
        /WORKER_RUNTIME_ROLE_PASSWORD/,
      ],
      // The group role is not a runtime login name either.
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE: WORKER_ROLE }, /LEVYRAIL_RUNTIME_ROLE/],
    ];
    for (const [env, want] of bad) {
      const text = refusal(env);
      expect([env, text]).toEqual([env, expect.stringMatching(want)]);
      expect(text).not.toMatch(/canary/);
    }
  });

  it("the worker password must differ from the runtime, auth and owner passwords", () => {
    expect(
      refusal({
        ...ok,
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: RT_PW,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: RT_PW,
      }),
    ).toMatch(/WORKER_RUNTIME_ROLE_PASSWORD must differ from LEVYRAIL_RUNTIME_ROLE_PASSWORD/);
    expect(
      refusal({
        ...ok,
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PW,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: AUTH_PW,
      }),
    ).toMatch(/WORKER_RUNTIME_ROLE_PASSWORD must differ from LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD/);
    const sameAsOwner = refusal({
      ...ok,
      MIGRATION_DATABASE_URL: `postgres://o:${WORKER_PW}@h/d`,
      LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PW,
    });
    expect(sameAsOwner).toMatch(/WORKER_RUNTIME_ROLE_PASSWORD must differ from the password/);
    expect(sameAsOwner).not.toContain(WORKER_PW);
  });
});

const group: RoleFacts = {
  rolcanlogin: false,
  rolsuper: false,
  rolbypassrls: false,
  rolcreaterole: false,
  rolcreatedb: false,
  rolreplication: false,
  rolinherit: true,
  groups: ["levyrail_app"],
  admin_groups: "0",
  settings: [],
  owned: "0",
  direct_privileges: "1", // EXECUTE on record_verification: its own grant, allowed
};

describe("the group role levyrail_worker (ADR-015 §2.2, §2.5)", () => {
  it("accepts the shape the migration creates: member of levyrail_app only", () => {
    expect(workerGroupProblems(group)).toEqual([]);
  });

  it.each<[string, Partial<RoleFacts>, RegExp]>([
    ["can log in", { rolcanlogin: true }, /can log in/],
    ["bypasses RLS", { rolbypassrls: true }, /has BYPASSRLS/],
    ["owns objects", { owned: "2" }, /owns database objects/],
    ["is not a member of levyrail_app", { groups: [] }, /member of levyrail_app only/],
    [
      "is also a member of levyrail_auth",
      { groups: ["levyrail_app", "levyrail_auth"] },
      /member of levyrail_app only/,
    ],
    ["has a role setting", { settings: ["0:role=levyrail_app"] }, /has role settings/],
    ["has ADMIN OPTION", { admin_groups: "1" }, /ADMIN OPTION/],
  ])("refuses a group that %s", (_name, over, want) => {
    const bad = workerGroupProblems({ ...group, ...over });
    expect(bad.length).toBeGreaterThan(0);
    expect(bad.join(";")).toMatch(want);
    expect(bad.every((m) => m.startsWith("role levyrail_worker "))).toBe(true);
  });
});
