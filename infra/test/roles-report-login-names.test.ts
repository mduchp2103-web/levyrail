// The names of the auth and worker logins the report expects follow the migration step
// (`apps/migrate/src/config.ts`): a given name wins, "" means not configured, unset means the default
// name when the password is set. No database and no tenant data (N/A: environment parsing only).
// Red before: `roles-report` read only the name, so a service with the worker password but without
// `LEVYRAIL_WORKER_RUNTIME_ROLE` was reported as "worker login not configured" (staging, cb47acb8).
import { describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { loginRoleNames } from "../checks/roles-report.js";

const pw = "a".repeat(24);
const other = "b".repeat(24);
const third = "c".repeat(24);
const base = {
  MIGRATION_DATABASE_URL: "postgres://owner:ownerpassword0123456789ab@h/db",
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: third,
};

describe("loginRoleNames", () => {
  it("uses the default names when only the passwords are set", () => {
    expect(
      loginRoleNames({
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: pw,
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: other,
      }),
    ).toEqual({ auth: "levyrail_auth_runtime", worker: "levyrail_worker_runtime" });
  });
  it("does not configure a login without its name or its password", () => {
    expect(loginRoleNames({})).toEqual({ auth: undefined, worker: undefined });
    // A password for one login says nothing about the other.
    expect(loginRoleNames({ LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: pw }).auth).toBeUndefined();
    expect(loginRoleNames({ LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: pw }).worker).toBeUndefined();
  });
  it("does not default a login whose password is empty (the migration step refuses an empty password and creates nothing)", () => {
    expect(loginRoleNames({ LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "" }).auth).toBeUndefined();
    expect(loginRoleNames({ LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: "" }).worker).toBeUndefined();
  });
  it("lets a given name win and an empty one switch the login off", () => {
    expect(
      loginRoleNames({
        LEVYRAIL_WORKER_RUNTIME_ROLE: "lr_w",
        LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: pw,
        LEVYRAIL_AUTH_RUNTIME_ROLE: "",
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: other,
      }),
    ).toEqual({ auth: undefined, worker: "lr_w" });
    expect(loginRoleNames({ LEVYRAIL_WORKER_RUNTIME_ROLE: "lr_w" }).worker).toBe("lr_w");
  });
  it("agrees with the names the migration step creates", () => {
    const env = {
      ...base,
      LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: pw,
      LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: other,
    };
    const cfg = loadMigrateConfig(env);
    const names = loginRoleNames(env);
    expect(names.auth).toBe(cfg.authRuntimeRole);
    expect(names.worker).toBe(cfg.workerRuntimeRole);
  });
  it("agrees with the migration step when neither password is set", () => {
    const cfg = loadMigrateConfig(base);
    expect(loginRoleNames(base).auth).toBe(cfg.authRuntimeRole);
    expect(loginRoleNames(base).worker).toBe(cfg.workerRuntimeRole);
    expect(cfg.authRuntimeRole).toBeUndefined();
    expect(cfg.workerRuntimeRole).toBeUndefined();
  });
});
