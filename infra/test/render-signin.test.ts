// What render.yaml declares for sign-up (ADR-005 §2.13, §8 item 6; ADR-005a): the variables the API
// reads once sign-up is switched on are asked for by name and never carry a value; the provider
// and the switch stay the founder's two hand edits; and with those two edits and well-formed
// values the API's own configuration loader accepts the result, in production.
// Two-tenant data: N/A (configuration only). No network: nothing here sends.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadAuthConfig } from "../../apps/api/src/auth/config.js";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";

interface EnvVar {
  key: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
  fromDatabase?: { name: string; property: string };
}
const root = resolve(import.meta.dirname, "../..");
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8")) as {
  services: { name: string; envVars?: EnvVar[] }[];
};
const vars = (name: string): EnvVar[] =>
  blueprint.services.find((s) => s.name === name)?.envVars ?? [];

/** The five variables sign-up reads on the API, beside the generated secrets. */
const SIGN_IN = [
  "DATABASE_URL_AUTH",
  "LEVYRAIL_APP_ORIGIN",
  "LEVYRAIL_TURNSTILE_SECRET",
  "LEVYRAIL_RESEND_API_KEY",
  "LEVYRAIL_EMAIL_FROM",
] as const;

/** What the founder types into Render: shapes only, nothing real. */
const TYPED: Record<string, string> = {
  DATABASE_URL:
    "postgres://levyrail_runtime:Runtime-password-0123456789ab@levyrail-db:5432/levyrail",
  DATABASE_URL_AUTH:
    "postgres://levyrail_auth_runtime:Auth-password-0123456789abcd@levyrail-db:5432/levyrail",
  LEVYRAIL_APP_ORIGIN: "https://app.example.com",
  LEVYRAIL_TURNSTILE_SECRET: "turnstile-typed-by-the-founder-0123456789",
  LEVYRAIL_RESEND_API_KEY: "re_typed_by_the_founder_0123456789ab",
  LEVYRAIL_EMAIL_FROM: "Levyrail <login@mail.example.com>",
};
/** The API's environment as Render builds it, plus the founder's two hand edits of step E. */
const apiEnv = (extra: Record<string, string | undefined> = {}) => {
  const env: Record<string, string | undefined> = {};
  for (const v of vars("levyrail-api")) {
    if (v.value !== undefined) env[v.key] = v.value;
    else if (v.generateValue === true) env[v.key] = randomBytes(32).toString("base64");
    else if (v.sync === false) env[v.key] = TYPED[v.key];
  }
  return { ...env, LEVYRAIL_EMAIL_PROVIDER: "resend", LEVYRAIL_SIGNUPS_ENABLED: "true", ...extra };
};
const load = (env: Record<string, string | undefined>) =>
  loadAuthConfig(env, "production", env.DATABASE_URL ?? "");

describe("render.yaml and sign-up (ADR-005 §8 item 6)", () => {
  it("asks for each sign-in variable by name on the API, with no value, and on no other service", () => {
    for (const key of SIGN_IN) {
      expect(vars("levyrail-api").find((v) => v.key === key)).toEqual({ key, sync: false });
      for (const s of blueprint.services)
        // The dashboard origin is also on the worker, for the link in a Telegram invitation (F2
        // spec §6, C1 on #935): the same typed value, no other sign-in variable.
        if (
          s.name !== "levyrail-api" &&
          !(key === "LEVYRAIL_APP_ORIGIN" && s.name === "levyrail-worker")
        )
          expect([s.name, (s.envVars ?? []).map((v) => v.key)]).toEqual([
            s.name,
            expect.not.arrayContaining([key]),
          ]);
    }
  });

  it("leaves the provider and the switch to the founder: off in the file, no provider named", () => {
    const api = vars("levyrail-api");
    expect(api.find((v) => v.key === "LEVYRAIL_SIGNUPS_ENABLED")?.value).toBe("false");
    expect(api.map((v) => v.key)).not.toContain("LEVYRAIL_EMAIL_PROVIDER");
    // Nothing that belongs to a test stack is declared for production.
    for (const key of ["LEVYRAIL_E2E_SECRET", "LEVYRAIL_HUMAN_CHECK"])
      expect(api.map((v) => v.key)).not.toContain(key);
  });

  it("as the file is (sign-up off), the API starts whatever was typed for the five, also `unset`", () => {
    const unset = Object.fromEntries(SIGN_IN.map((key) => [key, "unset"]));
    const env = apiEnv({ ...unset, LEVYRAIL_EMAIL_PROVIDER: undefined });
    env.LEVYRAIL_SIGNUPS_ENABLED = "false";
    expect(load(env).signIn).toBeNull();
    // And once the switch is on, `unset` is refused by name: never a silent start.
    for (const key of SIGN_IN) expect(() => load(apiEnv({ [key]: "unset" }))).toThrow(key);
  });

  it("with resend and the switch on, production accepts the blueprint's variables", () => {
    const signIn = load(apiEnv()).signIn;
    expect(signIn).toMatchObject({
      authDatabaseUrl: TYPED.DATABASE_URL_AUTH,
      appOrigin: "https://app.example.com",
      email: { provider: "resend", from: "Levyrail <login@mail.example.com>" },
      humanCheck: { kind: "turnstile", hostname: "app.example.com" },
      signupsPerIpDay: 3,
    });
  });

  it("each of the five is needed: without it the API refuses to start and names it", () => {
    for (const key of SIGN_IN) expect(() => load(apiEnv({ [key]: undefined }))).toThrow(key);
  });

  it("the release job is asked for the sign-in role's password, and accepts both passwords", () => {
    const migrate = vars("levyrail-migrate");
    expect(migrate.find((v) => v.key === "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD")).toEqual({
      key: "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD",
      sync: false,
    });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-migrate")
        expect((s.envVars ?? []).map((v) => v.key)).not.toContain(
          "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD",
        );
    const env: Record<string, string> = {
      LEVYRAIL_ENV: "production",
      MIGRATION_DATABASE_URL:
        "postgres://levyrail_owner:Owner-password-0123456789abcd@levyrail-db:5432/levyrail",
      LEVYRAIL_RUNTIME_ROLE_PASSWORD: "Runtime-password-0123456789ab",
      LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: "Auth-password-0123456789abcd",
    };
    expect(() => loadMigrateConfig(env)).not.toThrow();
    expect(() =>
      loadMigrateConfig({
        ...env,
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: env.LEVYRAIL_RUNTIME_ROLE_PASSWORD ?? "",
      }),
    ).toThrow(/LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD must differ/);
  });
});
