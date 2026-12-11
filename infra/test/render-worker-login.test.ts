// ADR-015 §2.4: the release job creates the worker's login role (`levyrail_worker_runtime`), and
// `roles-report`, its last step, must be told the same name or it reports the real login as a
// stranger. So render.yaml names the role, asks the founder for the password (never a value in the
// file), and only the release job gets either. The worker's own DATABASE_URL stays a typed secret.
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
}
const root = resolve(import.meta.dirname, "../..");
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8")) as {
  services: { name: string; envVars?: EnvVar[] }[];
};
const vars = (name: string) => blueprint.services.find((s) => s.name === name)?.envVars ?? [];
const PASSWORD = "LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD";
const ROLE = "LEVYRAIL_WORKER_RUNTIME_ROLE";

describe("render.yaml and the worker's login role (ADR-015)", () => {
  it("the release job is asked for the password, typed by the founder, and names the role", () => {
    const migrate = vars("levyrail-migrate");
    expect(migrate.find((v) => v.key === PASSWORD)).toEqual({ key: PASSWORD, sync: false });
    expect(migrate.find((v) => v.key === ROLE)).toEqual({
      key: ROLE,
      value: "levyrail_worker_runtime",
    });
  });

  it("no other service gets the password or the role name", () => {
    for (const s of blueprint.services)
      if (s.name !== "levyrail-migrate")
        for (const key of [PASSWORD, ROLE])
          expect([s.name, (s.envVars ?? []).map((v) => v.key)]).toEqual([
            s.name,
            expect.not.arrayContaining([key]),
          ]);
  });

  it("the name in render.yaml is the one the job creates, and the job accepts the shape typed", () => {
    const env: Record<string, string> = {
      MIGRATION_DATABASE_URL:
        "postgres://levyrail_owner:Owner-password-0123456789abcd@levyrail-db:5432/levyrail",
      LEVYRAIL_RUNTIME_ROLE_PASSWORD: "Runtime-password-0123456789ab",
      LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "Auth-password-0123456789abcd",
      [PASSWORD]: "Worker-password-0123456789abc",
    };
    for (const v of vars("levyrail-migrate")) if (v.value !== undefined) env[v.key] = v.value;
    const config = loadMigrateConfig(env);
    expect(config.workerRuntimeRole).toBe("levyrail_worker_runtime");
    expect(config.workerRuntimePassword).toBe("Worker-password-0123456789abc");
    // Without the password the name alone means "check only": the job still starts.
    const withoutPassword = Object.fromEntries(Object.entries(env).filter(([k]) => k !== PASSWORD));
    expect(loadMigrateConfig(withoutPassword).workerRuntimePassword).toBeUndefined();
  });

  it("the worker's DATABASE_URL is a typed secret, not a value in the file", () => {
    const url = vars("levyrail-worker").find((v) => v.key === "DATABASE_URL");
    expect(url).toEqual({ key: "DATABASE_URL", sync: false });
  });
});
