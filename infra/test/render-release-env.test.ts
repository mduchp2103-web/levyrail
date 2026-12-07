// The release job runs two programs on one environment: the migration (apps/migrate) creates the sign-in
// login role and roles-report (infra/checks/roles-report.ts) then lists who is in the two groups. The
// migration names the role by default, roles-report does not: with the variable unset it reads "auth login
// not configured" and reports the real login as a stranger in levyrail_auth (found on staging, 7 Dec 2026).
// So render.yaml names the role, and the name is the one the migration creates.
// Two-tenant data: N/A (configuration only). No network: nothing here connects.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";

interface EnvVar {
  key: string;
  value?: string;
  sync?: boolean;
  fromDatabase?: unknown;
}
const root = resolve(import.meta.dirname, "../..");
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8")) as {
  services: { name: string; envVars?: EnvVar[] }[];
};
const migrate = blueprint.services.find((s) => s.name === "levyrail-migrate")?.envVars ?? [];

/** The job's environment as Render builds it; what the founder types is a shape, never a value. */
const jobEnv = (): Record<string, string> => {
  const env: Record<string, string> = {
    MIGRATION_DATABASE_URL:
      "postgres://levyrail_owner:Owner-password-0123456789abcd@levyrail-db:5432/levyrail",
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: "Runtime-password-0123456789ab",
    LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "Auth-password-0123456789abcd",
  };
  for (const v of migrate) if (v.value !== undefined) env[v.key] = v.value;
  return env;
};

describe("render.yaml and the release job's role names", () => {
  it("names the sign-in login role, and it is the one the migration creates", () => {
    const declared = migrate.find((v) => v.key === "LEVYRAIL_AUTH_RUNTIME_ROLE");
    expect(declared?.value).toBeTypeOf("string");
    const withoutIt = { ...jobEnv() };
    delete withoutIt.LEVYRAIL_AUTH_RUNTIME_ROLE;
    // What the migration makes when it is not told a name is what roles-report must be told.
    expect(loadMigrateConfig(withoutIt).authRuntimeRole).toBe(declared?.value);
    expect(loadMigrateConfig(jobEnv()).authRuntimeRole).toBe(declared?.value);
  });

  it("does not name the runtime login role: the migration and roles-report default it alike", () => {
    expect(migrate.map((v) => v.key)).not.toContain("LEVYRAIL_RUNTIME_ROLE");
    // roles-report: `env.LEVYRAIL_RUNTIME_ROLE ?? "levyrail_runtime"`.
    expect(loadMigrateConfig(jobEnv()).runtimeRole).toBe("levyrail_runtime");
  });

  it("the role name is no secret: a value in the file, and on no other service", () => {
    expect(migrate.find((v) => v.key === "LEVYRAIL_AUTH_RUNTIME_ROLE")?.sync).toBeUndefined();
    for (const s of blueprint.services)
      if (s.name !== "levyrail-migrate")
        expect((s.envVars ?? []).map((v) => v.key)).not.toContain("LEVYRAIL_AUTH_RUNTIME_ROLE");
  });
});
