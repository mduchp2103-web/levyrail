// ADR-005a §2.4 and issue #212, without a database: the configuration of the second login role
// (`levyrail_auth_runtime`) and the rules for it and for the group role `levyrail_auth`.
// Two-tenant data: N/A (configuration and role facts only).
import { DEV_ONLY_VARIABLES } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  AUTH_ROLE,
  type RoleFacts,
  authGroupProblems,
  authRoleProblems,
  loadMigrateConfig,
  migrateDiagnostic,
  roleProblems,
} from "../src/config.js";

const ok = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
const RT_PW = "runtime-canary-aaaaaaaaaaaa";
const AUTH_PW = "auth-canary-bbbbbbbbbbbbbbbb";
const refusal = (env: Record<string, string | undefined>): string => {
  try {
    loadMigrateConfig(env);
    return "no error";
  } catch (e) {
    return migrateDiagnostic(e);
  }
};

describe("auth login role configuration (ADR-005a §2.4)", () => {
  it("is opt-in: with neither variable the job neither creates nor checks it", () => {
    const c = loadMigrateConfig(ok);
    expect(c.authRuntimeRole).toBeUndefined();
    expect(c.authRuntimePassword).toBeUndefined();
  });

  it("a password alone selects the default name; a name alone means check only", () => {
    const withPassword = loadMigrateConfig({ ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PW });
    expect(withPassword.authRuntimeRole).toBe("levyrail_auth_runtime");
    expect(withPassword.authRuntimePassword).toBe(AUTH_PW);
    const checkOnly = loadMigrateConfig({ ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE: "my_auth_login" });
    expect(checkOnly.authRuntimeRole).toBe("my_auth_login");
    expect(checkOnly.authRuntimePassword).toBeUndefined();
  });

  it("refuses a bad name or password, naming the variable and never a value", () => {
    const bad: [Record<string, string | undefined>, RegExp][] = [
      [{ ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE: 'x"; drop role y; --' }, /LEVYRAIL_AUTH_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE: "levyrail_app" }, /LEVYRAIL_AUTH_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE: AUTH_ROLE }, /LEVYRAIL_AUTH_RUNTIME_ROLE/],
      [
        { ...ok, LEVYRAIL_RUNTIME_ROLE: "same_login", LEVYRAIL_AUTH_RUNTIME_ROLE: "same_login" },
        /LEVYRAIL_AUTH_RUNTIME_ROLE/,
      ],
      [
        { ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "canary-short" },
        /AUTH_RUNTIME_ROLE_PASSWORD/,
      ],
      [
        { ...ok, LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "canary with spaces and 24 chars long" },
        /AUTH_RUNTIME_ROLE_PASSWORD/,
      ],
      [
        {
          ...ok,
          LEVYRAIL_RUNTIME_ROLE_PASSWORD: RT_PW,
          LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: RT_PW,
        },
        /must differ/,
      ],
      // Neither login may share the owner's password (read from the URL, never printed).
      [
        {
          ...ok,
          MIGRATION_DATABASE_URL: `postgres://o:${AUTH_PW}@h/d`,
          LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PW,
        },
        /must differ from the password of MIGRATION_DATABASE_URL/,
      ],
      [
        {
          ...ok,
          MIGRATION_DATABASE_URL: `postgres://o:${RT_PW}@h/d`,
          LEVYRAIL_RUNTIME_ROLE_PASSWORD: RT_PW,
        },
        /must differ from the password of MIGRATION_DATABASE_URL/,
      ],
      [{ ...ok, DATABASE_URL_AUTH: "postgres://a:canary-pw@h/d" }, /DATABASE_URL_AUTH must not/],
    ];
    for (const [env, pattern] of bad) {
      expect(refusal(env)).toMatch(pattern);
      expect(refusal(env)).not.toMatch(/canary/);
    }
  });

  it("the development variables of the shared list are refused outside development", () => {
    // One list, in @levyrail/contracts (issue #192): the job keeps no copy of it.
    for (const name of DEV_ONLY_VARIABLES)
      for (const value of ["canary-value", ""]) {
        const text = refusal({ ...ok, [name]: value });
        expect(text).toContain(name);
        expect(text).not.toMatch(/canary/);
      }
  });
});

const facts = (over: Partial<RoleFacts>): RoleFacts => ({
  rolcanlogin: true,
  rolsuper: false,
  rolbypassrls: false,
  rolcreaterole: false,
  rolcreatedb: false,
  rolreplication: false,
  rolinherit: false,
  groups: [AUTH_ROLE],
  admin_groups: "0",
  settings: [`0:role=${AUTH_ROLE}`],
  owned: "0",
  direct_privileges: "0",
  ...over,
});
const group = facts({
  rolcanlogin: false,
  groups: [],
  settings: [],
});

describe("role rules for the auth login role and levyrail_auth (ADR-005a §2.4, §2.5)", () => {
  it("a correct pair has no problem", () => {
    expect(authRoleProblems("auth_login", facts({}), group)).toEqual([]);
  });

  it("every excess power of the auth login role is a problem", () => {
    const cases: [Partial<RoleFacts>, RegExp][] = [
      [{ rolsuper: true }, /superuser/],
      [{ rolbypassrls: true }, /BYPASSRLS/],
      [{ rolcreaterole: true }, /CREATEROLE/],
      [{ rolinherit: true }, /NOINHERIT/],
      [{ rolcanlogin: false }, /cannot log in/],
      [{ owned: "1" }, /owns database objects/],
      [{ direct_privileges: "2" }, /direct privileges/],
      [{ admin_groups: "1" }, /ADMIN OPTION/],
      // Not a member of levyrail_auth only: also in levyrail_app, or in nothing, or in another role.
      [{ groups: [AUTH_ROLE, "levyrail_app"] }, /member of levyrail_auth only/],
      [{ groups: ["levyrail_app"] }, /member of levyrail_auth only/],
      [{ groups: [] }, /member of levyrail_auth only/],
      [{ settings: [] }, /single setting role=levyrail_auth/],
      [{ settings: [`0:role=levyrail_app`] }, /single setting role=levyrail_auth/],
      [{ settings: [`0:role=${AUTH_ROLE}`, "5:role=postgres"] }, /single setting/],
    ];
    for (const [over, pattern] of cases) {
      const found = authRoleProblems("auth_login", facts(over), group).join("; ");
      expect([over, found]).toEqual([over, expect.stringMatching(pattern)]);
      expect(found).toContain("auth runtime role auth_login");
    }
  });

  it("the group role levyrail_auth is checked too", () => {
    const cases: [Partial<RoleFacts>, RegExp][] = [
      [{ rolcanlogin: true }, /can log in/],
      [{ rolbypassrls: true }, /BYPASSRLS/],
      [{ owned: "3" }, /owns database objects/],
      [{ groups: ["levyrail_app"] }, /member of another role/],
      [{ settings: ["0:statement_timeout=1"] }, /role settings/],
    ];
    for (const [over, pattern] of cases) {
      const found = authRoleProblems("auth_login", facts({}), { ...group, ...over }).join("; ");
      expect([over, found]).toEqual([over, expect.stringMatching(pattern)]);
      expect(found).toContain("role levyrail_auth");
    }
  });

  it("the group role alone can be checked without a login role", () => {
    expect(authGroupProblems(group)).toEqual([]);
    expect(authGroupProblems({ ...group, rolbypassrls: true }).join("; ")).toMatch(
      /role levyrail_auth has BYPASSRLS/,
    );
  });

  it("the runtime rules keep their wording and still name levyrail_app", () => {
    const app = facts({ rolcanlogin: false, groups: [], settings: [] });
    const runtime = facts({ groups: ["levyrail_app"], settings: ["0:role=levyrail_app"] });
    expect(roleProblems("rt", runtime, app)).toEqual([]);
    expect(roleProblems("rt", { ...runtime, groups: ["levyrail_app", AUTH_ROLE] }, app)).toEqual([
      "runtime role rt must be a member of levyrail_app only",
    ]);
  });
});
