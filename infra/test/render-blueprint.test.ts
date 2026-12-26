// The Render Blueprint (render.yaml; docs/lev-005/deploy-spec.md §3, §4, §10; ADR-003; ADR-005a).
// It is validated against Render's own JSON schema (infra/test/fixtures/render.schema.json, fetched
// from https://render.com/schema/render.yaml.json on 30/11/2026: replace it when Render changes it),
// and then against what this repository decided: Frankfurt, no auto-deploy, no secret value, no
// development variable, the right secret on the right service, a connection budget that fits.
// Two-tenant data: N/A (configuration only).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { probeUrl } from "../alerts/probe.js";
import { loadAuthConfig } from "../../apps/api/src/auth/config.js";
import { loadApiConfig } from "../../apps/api/src/main.js";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { loadConfig as loadWorkerConfig } from "../../apps/worker/src/config.js";

const root = resolve(import.meta.dirname, "../..");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === "node_modules" || e.name === "dist"
      ? []
      : e.isDirectory()
        ? walk(resolve(dir, e.name))
        : [resolve(dir, e.name)],
  );
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");

interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
  fromDatabase?: { name: string; property: string };
  fromGroup?: string;
}
interface Service {
  type: string;
  name: string;
  runtime?: string;
  region?: string;
  plan?: string;
  schedule?: string;
  dockerfilePath?: string;
  dockerContext?: string;
  dockerCommand?: string;
  autoDeployTrigger?: string;
  healthCheckPath?: string;
  maxShutdownDelaySeconds?: number;
  staticPublishPath?: string;
  buildCommand?: string;
  envVars?: EnvVar[];
  routes?: { type: string; source: string; destination: string }[];
  headers?: { path: string; name: string; value: string }[];
}
interface Blueprint {
  services: Service[];
  databases: {
    name: string;
    region: string;
    plan: string;
    postgresMajorVersion: string;
    user: string;
    ipAllowList?: unknown[];
    connectionPool?: string;
  }[];
  envVarGroups?: unknown[];
}
const text = read("render.yaml");
const blueprint = parse(text, { merge: true }) as Blueprint;
const service = (name: string): Service => {
  const s = blueprint.services.find((x) => x.name === name);
  if (s === undefined) throw new Error(`no service ${name}`);
  return s;
};
const vars = (name: string): EnvVar[] => service(name).envVars ?? [];
const names = (name: string) => vars(name).map((v) => v.key);
const valueOf = (name: string, key: string) => vars(name).find((v) => v.key === key)?.value;

describe("render.yaml against Render's schema", () => {
  it("is valid (draft 2020-12, unevaluated properties refused)", () => {
    const schema = JSON.parse(read("infra/test/fixtures/render.schema.json")) as object;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const validate = ajv.compile(schema);
    const ok = validate(blueprint);
    expect(ok ? [] : validate.errors?.map((e) => `${e.instancePath} ${e.message ?? ""}`)).toEqual(
      [],
    );
  });

  it("the schema copy is the one Render publishes for blueprints, with the plans and regions used here", () => {
    const schema = JSON.parse(read("infra/test/fixtures/render.schema.json")) as {
      $id: string;
      definitions: Record<string, { enum?: string[] }>;
    };
    expect(schema.$id).toBe("https://render.com/schema/render.yaml.json");
    expect(schema.definitions.region?.enum).toContain("frankfurt");
    expect(schema.definitions.postgresPlan?.enum).toContain("basic-1gb");
    expect(schema.definitions.serverPlan?.enum).toContain("starter");
  });
});

describe("what ADR-003 and the deploy spec decided", () => {
  it("everything is in Frankfurt, on the plans of ADR-003, with Postgres 17 reachable only privately", () => {
    for (const s of blueprint.services.filter((x) => x.runtime !== "static")) {
      expect([s.name, s.region]).toEqual([s.name, "frankfurt"]);
      expect([s.name, s.plan]).toEqual([s.name, "starter"]);
    }
    const [db] = blueprint.databases;
    expect(blueprint.databases).toHaveLength(1);
    expect(db).toMatchObject({
      region: "frankfurt",
      plan: "basic-1gb",
      postgresMajorVersion: "17",
      user: "levyrail_owner",
      ipAllowList: [],
    });
    expect(db?.connectionPool).toBeUndefined(); // no transaction pooler: the job takes session locks
  });

  it("nothing deploys by itself: a release is one SHA, on purpose", () => {
    for (const s of blueprint.services)
      expect([s.name, s.autoDeployTrigger]).toEqual([s.name, "off"]);
  });

  it("the services are the ones of the spec, with the right kind and command", () => {
    expect(blueprint.services.map((s) => [s.name, s.type, s.runtime ?? ""])).toEqual([
      ["levyrail-api", "web", "docker"],
      ["levyrail-worker", "worker", "docker"],
      ["levyrail-mcp", "web", "docker"],
      ["levyrail-migrate", "cron", "docker"],
      ["levyrail-probe", "cron", "docker"],
      ["levyrail-seo-check", "cron", "docker"],
      ["levyrail-backup", "cron", "docker"],
      ["levyrail-web", "web", "static"],
      ["levyrail-landing", "web", "static"],
    ]);
    expect(service("levyrail-api").healthCheckPath).toBe("/ready");
    // The migration job never fires by itself: 31 February.
    expect(service("levyrail-migrate").schedule).toBe("0 0 31 2 *");
    expect(service("levyrail-migrate").dockerCommand).toBe("sh infra/ops/release.sh");
    expect(service("levyrail-probe").schedule).toBe("*/5 * * * *");
    expect(service("levyrail-probe").dockerCommand).toBe("tsx infra/alerts/probe.ts");
    expect(service("levyrail-backup").schedule).toBe("17 2 * * *");
  });

  it("every Dockerfile and published path exists, and a command names a script that exists", () => {
    for (const s of blueprint.services.filter((x) => x.runtime === "docker")) {
      expect(
        existsSync(resolve(root, s.dockerfilePath ?? "missing")),
        `${s.name} ${String(s.dockerfilePath)}`,
      ).toBe(true);
      expect(s.dockerContext).toBe(".");
    }
    expect(
      existsSync(resolve(root, service("levyrail-landing").staticPublishPath ?? "missing")),
    ).toBe(true);
    expect(existsSync(resolve(root, "infra/landing/public/index.html"))).toBe(true);
    // Every entry point a command or a Dockerfile CMD names, including the ones that are other
    // sessions' PRs (the API entry point, the worker's): CI is red here until they have merged.
    for (const script of [
      "apps/migrate/src/main.ts",
      "apps/api/src/main.ts",
      "apps/worker/src/main.ts",
      "infra/seed/seed.ts",
      "infra/alerts/probe.ts",
      "infra/backup/daily.sh",
      "infra/checks/rls-smoke.ts",
      "infra/checks/roles-report.ts",
      "infra/checks/outbound.ts",
    ])
      expect(existsSync(resolve(root, script)), script).toBe(true);
  });

  it("the worker gets time to finish a job before a stop kills it (rule 5)", () => {
    // 2 x the CMS deadline (15 s by default) + 5 s = 35 s is the longest a job runs.
    expect(service("levyrail-worker").maxShutdownDelaySeconds).toBeGreaterThanOrEqual(45);
  });
});

/** Variables that must never carry a literal value in this file, by what their names say. */
const NOT_SECRET = new Set(["RCLONE_CONFIG_OFFSITE_TYPE", "LEVYRAIL_FREE_MAX_KEYS"]); // names that look secret and are not
const SECRETISH =
  /(SECRET|PASSWORD|TOKEN|KEY|CRED|REMOTE|RECIPIENT|DATABASE_URL|PGPASS|PUBLIC_KEY|DEMO_BLOG)/;

describe("secrets: none in the file, each one on the service that needs it", () => {
  it("a variable with a secret-looking name is never a literal; it is entered, generated or referenced", () => {
    for (const s of blueprint.services)
      for (const v of s.envVars ?? []) {
        const how = [
          v.value !== undefined ? "value" : "",
          v.sync === false ? "sync:false" : "",
          v.generateValue === true ? "generateValue" : "",
          v.fromDatabase !== undefined ? "fromDatabase" : "",
        ].filter((x) => x !== "");
        expect([s.name, v.key, how.length]).toEqual([s.name, v.key, 1]); // exactly one way
        if (SECRETISH.test(v.key ?? "") && !NOT_SECRET.has(v.key ?? ""))
          expect([s.name, v.key, how[0]]).not.toEqual([s.name, v.key, "value"]);
      }
  });

  it("environment groups are not used: Render ignores sync:false in them (spec §1)", () => {
    expect(blueprint.envVarGroups).toBeUndefined();
    for (const s of blueprint.services)
      for (const v of s.envVars ?? []) expect(v.fromGroup).toBeUndefined();
  });

  it("the owner's connection string and the runtime role password are on the migration job only", () => {
    for (const s of blueprint.services) {
      const has = names(s.name);
      const migrate = s.name === "levyrail-migrate";
      expect([s.name, has.includes("MIGRATION_DATABASE_URL")]).toEqual([s.name, migrate]);
      expect([s.name, has.includes("LEVYRAIL_RUNTIME_ROLE_PASSWORD")]).toEqual([s.name, migrate]);
    }
    expect(
      vars("levyrail-migrate").find((v) => v.key === "MIGRATION_DATABASE_URL")?.fromDatabase,
    ).toEqual({
      name: "levyrail-db",
      property: "connectionString",
    });
  });

  it("the database is referenced only where the owner may use it: the migration job and the backup (ADR-003 check 1)", () => {
    // `fromDatabase` hands a service the OWNER's connection string or password. Only these two may
    // have it, and only these properties: a copy-paste of a reference onto the API, the worker, the
    // probe or under the name DATABASE_URL would give a tenant-facing process the owner role.
    const allowed: Record<string, Record<string, string>> = {
      "levyrail-migrate": { MIGRATION_DATABASE_URL: "connectionString" },
      "levyrail-backup": {
        PGHOST: "host",
        PGPORT: "port",
        PGDATABASE: "database",
        PGUSER: "user",
        PGPASSWORD: "password",
      },
    };
    for (const s of blueprint.services) {
      const seen: Record<string, string | undefined> = {};
      for (const v of vars(s.name))
        if (v.fromDatabase !== undefined) seen[v.key ?? "?"] = v.fromDatabase.property;
      expect([s.name, seen]).toEqual([s.name, allowed[s.name] ?? {}]);
      for (const v of vars(s.name))
        if (v.fromDatabase) expect(v.fromDatabase.name).toBe("levyrail-db");
    }
  });

  it("the runtime URLs are entered by hand and nothing else: no value, no reference, no generated value", () => {
    for (const name of ["levyrail-api", "levyrail-worker"])
      expect(vars(name).find((v) => v.key === "DATABASE_URL")).toEqual({
        key: "DATABASE_URL",
        sync: false,
      });
    expect(vars("levyrail-api").find((v) => v.key === "DATABASE_URL_AUTH")).toBeOneOf([
      undefined,
      { key: "DATABASE_URL_AUTH", sync: false },
    ]);
  });

  it("each service builds from its own Dockerfile: a swapped path would run another service's code", () => {
    expect(
      Object.fromEntries(
        blueprint.services
          .filter((s) => s.runtime === "docker")
          .map((s) => [s.name, s.dockerfilePath]),
      ),
    ).toEqual({
      "levyrail-api": "./infra/docker/api.Dockerfile",
      "levyrail-worker": "./infra/docker/worker.Dockerfile",
      "levyrail-mcp": "./infra/mcp/Dockerfile",
      "levyrail-migrate": "./infra/docker/tools.Dockerfile",
      "levyrail-probe": "./infra/docker/tools.Dockerfile",
      "levyrail-seo-check": "./infra/docker/tools.Dockerfile",
      "levyrail-backup": "./infra/backup/Dockerfile",
    });
  });

  it("the runtime URL is on api and worker, the credentials of the demo site on the worker, nowhere else", () => {
    for (const s of blueprint.services) {
      const has = names(s.name);
      const runtime = ["levyrail-api", "levyrail-worker"].includes(s.name);
      expect([s.name, has.includes("DATABASE_URL")]).toEqual([s.name, runtime]);
      expect([s.name, has.some((k) => k?.startsWith("LEVYRAIL_CRED_"))]).toEqual([
        s.name,
        s.name === "levyrail-worker",
      ]);
      // The auth pool's URL belongs to the API alone, once the sign-in routes read it (ADR-005a).
      if (has.includes("DATABASE_URL_AUTH")) expect(s.name).toBe("levyrail-api");
    }
  });

  it("the keys of the API are generated by Render, never typed", () => {
    for (const key of [
      "LEVYRAIL_API_KEY_PEPPER",
      "LEVYRAIL_SESSION_SECRET",
      "LEVYRAIL_IP_HASH_KEY",
      "LEVYRAIL_CHAT_CODE_KEY",
    ])
      expect(vars("levyrail-api").find((v) => v.key === key)?.generateValue).toBe(true);
  });

  it("the OAuth providers' variables (login and read-only connect) are typed by the founder, never generated, and only the API has them", () => {
    const keys = [
      "LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID",
      "LEVYRAIL_OAUTH_GOOGLE_CLIENT_SECRET",
      "LEVYRAIL_OAUTH_GITHUB_CLIENT_ID",
      "LEVYRAIL_OAUTH_GITHUB_CLIENT_SECRET",
      "LEVYRAIL_OAUTH_NOTION_CLIENT_ID",
      "LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET",
      "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID",
      "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET",
    ];
    for (const key of keys)
      expect(vars("levyrail-api").find((v) => v.key === key)).toEqual({ key, sync: false });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api")
        for (const key of keys) expect(names(s.name)).not.toContain(key);
  });

  it("the Google client of the Search Console connect is typed by the founder, never generated, and only the API and the worker have it", () => {
    // ADR-011b §2.2: the one OAuth pair that also reaches the worker; every other service is without it.
    const keys = [
      "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_ID",
      "LEVYRAIL_OAUTH_GOOGLE_CONNECT_CLIENT_SECRET",
    ];
    for (const service of ["levyrail-api", "levyrail-worker"])
      for (const key of keys)
        expect(vars(service).find((v) => v.key === key)).toEqual({ key, sync: false });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api" && s.name !== "levyrail-worker")
        for (const key of keys) expect(names(s.name)).not.toContain(key);
  });

  it("the Slack install app is typed by the founder, never generated, and only the API has it", () => {
    const keys = ["LEVYRAIL_SLACK_CLIENT_ID", "LEVYRAIL_SLACK_CLIENT_SECRET"];
    for (const key of keys)
      expect(vars("levyrail-api").find((v) => v.key === key)).toEqual({ key, sync: false });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api")
        for (const key of keys) expect(names(s.name)).not.toContain(key);
  });

  it("the connector secret key is typed by the founder, never generated, on the API and the worker only", () => {
    // The API seals the secrets of the read-only connections, the worker opens them: one value, two services.
    const key = "LEVYRAIL_CONNECTOR_SECRET_KEY";
    for (const service of ["levyrail-api", "levyrail-worker"])
      expect(vars(service).find((v) => v.key === key)).toEqual({ key, sync: false });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api" && s.name !== "levyrail-worker")
        expect(names(s.name)).not.toContain(key);
  });

  it("the Telegram webhook secret is typed by the founder, never generated, and only the API has it", () => {
    // Telegram's setWebhook refuses `+`, `/` and `=`, which Render's generated base64 can hold.
    expect(vars("levyrail-api").find((v) => v.key === "LEVYRAIL_TELEGRAM_WEBHOOK_SECRET")).toEqual({
      key: "LEVYRAIL_TELEGRAM_WEBHOOK_SECRET",
      sync: false,
    });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api")
        expect(names(s.name)).not.toContain("LEVYRAIL_TELEGRAM_WEBHOOK_SECRET");
  });

  it("the worker's Telegram bot token is typed by the founder, never generated, and only the worker has it; the origin is the API's", () => {
    // The bot token is a secret of the worker alone (the API never calls Telegram, it only answers).
    expect(vars("levyrail-worker").find((v) => v.key === "LEVYRAIL_TELEGRAM_BOT_TOKEN")).toEqual({
      key: "LEVYRAIL_TELEGRAM_BOT_TOKEN",
      sync: false,
    });
    for (const s of blueprint.services)
      if (s.name !== "levyrail-worker")
        expect(names(s.name)).not.toContain("LEVYRAIL_TELEGRAM_BOT_TOKEN");
    // The same dashboard origin as the API, typed once more by hand (no cross-service reference).
    for (const name of ["levyrail-api", "levyrail-worker"])
      expect(vars(name).find((v) => v.key === "LEVYRAIL_APP_ORIGIN")).toEqual({
        key: "LEVYRAIL_APP_ORIGIN",
        sync: false,
      });
  });

  it("the backup job reads the database through references, over TLS, and names no URL", () => {
    const backup = vars("levyrail-backup");
    for (const key of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD"])
      expect(backup.find((v) => v.key === key)?.fromDatabase?.name).toBe("levyrail-db");
    expect(valueOf("levyrail-backup", "PGSSLMODE")).toBe("require");
    expect(valueOf("levyrail-backup", "LEVYRAIL_ENV")).toBe("production");
    expect(names("levyrail-backup")).not.toContain("DATABASE_URL");
    // The private key is never configured here, only the public one.
    expect(names("levyrail-backup").filter((k) => /PRIVATE|SECRET_KEY(?!_)/.test(k ?? ""))).toEqual(
      [],
    );
  });

  it("no development allowance and no fake provider reaches a deployed service", () => {
    const forbidden = [
      "LEVYRAIL_DEV_PRIVATE_HOSTS",
      "NODE_EXTRA_CA_CERTS",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
    ];
    for (const s of blueprint.services) {
      for (const k of forbidden)
        expect([s.name, names(s.name)]).toEqual([s.name, expect.not.arrayContaining([k])]);
      expect(valueOf(s.name, "LEVYRAIL_HUMAN_CHECK")).not.toBe("fake");
      expect(["console", "fake"]).not.toContain(valueOf(s.name, "LEVYRAIL_EMAIL_PROVIDER"));
      if (valueOf(s.name, "LEVYRAIL_ENV") !== undefined)
        expect([s.name, valueOf(s.name, "LEVYRAIL_ENV")]).toEqual([s.name, "production"]);
    }
    expect(text).not.toMatch(
      /NODE_EXTRA_CA_CERTS|LEVYRAIL_DEV_PRIVATE_HOSTS|ANTHROPIC_BASE_URL|ANTHROPIC_CUSTOM_HEADERS/,
    );
    for (const name of [
      "levyrail-api",
      "levyrail-worker",
      "levyrail-migrate",
      "levyrail-probe",
      "levyrail-backup",
    ])
      expect(valueOf(name, "LEVYRAIL_ENV")).toBe("production");
  });

  it("the file holds no connection string, key or credential-looking text", () => {
    const code = text
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/postgres(ql)?:\/\/[^\s"']+@/i);
    expect(code).not.toMatch(/BEGIN (PGP|RSA|OPENSSH|PRIVATE)|AKIA[0-9A-Z]{12}|lr_(live|test)_/);
    expect(code).not.toMatch(/[A-Za-z0-9+/]{40,}={0,2}/); // no long base64-looking secret
    expect(code).not.toMatch(/[0-9a-f]{32,}/i); // nor a hex one (a generated password)
    // every literal `value:` is short, or one of the known long header values (CSP, Permissions-Policy)
    for (const m of code.matchAll(/^\s*value:\s*"?([^"\n]+)"?\s*$/gm)) {
      const v = m[1] ?? "";
      if (v.length >= 24) expect(v).toMatch(/^(default-src |camera=\(\))/);
    }
  });
});

describe("limits and first-week values (ADR-005 §2.5, §2.10, spec §10)", () => {
  const api = (key: string) => String(valueOf("levyrail-api", key));

  it("LEVYRAIL_FREE_DAILY_ACTIONS and LEVYRAIL_FREE_MAX_KEYS are read by the API (#515)", () => {
    // Was "declared but not enforced": red the day the code read it (loadAuthConfig does since #515),
    // as its own comment said. The value is checked below and in apps/api's config test.
    // LEVYRAIL_SIGNUPS_PER_IP_DAY is not listed on purpose: the sign-in configuration (#512) reads it,
    // and it only has effect with sign-ups enabled.
    const sources = ["apps", "packages"]
      .flatMap((d) => walk(resolve(root, d)))
      .filter((f) => /\.ts$/.test(f) && !/[\\/](test|node_modules|dist)[\\/]/.test(f))
      .map((f) => readFileSync(f, "utf8"));
    // a read is the name as a string literal or as env.NAME (a comment in backticks is not a read)
    const reads = (name: string) =>
      sources.filter((t) => new RegExp(`["']${name}["']|env\\.${name}\\b`).test(t)).length;
    for (const name of ["LEVYRAIL_FREE_DAILY_ACTIONS", "LEVYRAIL_FREE_MAX_KEYS"])
      expect([name, reads(name) > 0]).toEqual([name, true]);
    // what the API accepts: whole digits, at most six, as `int` of loadAuthConfig reads them
    expect(api("LEVYRAIL_FREE_DAILY_ACTIONS")).toMatch(/^[0-9]{1,6}$/);
  });

  it("LEVYRAIL_COST_CURRENCY is USD on the worker, the same value as on the API (maintainer, levyrail-ops #5 8071361791)", () => {
    // One currency per org (hard rule 1): the two services must not name two currencies for one org.
    // A value, not a secret: no `sync: false`. The worker's evidence-pack builder reads it once that
    // code is on main; until then it has no effect.
    expect(valueOf("levyrail-worker", "LEVYRAIL_COST_CURRENCY")).toBe("USD");
    expect(valueOf("levyrail-worker", "LEVYRAIL_COST_CURRENCY")).toBe(
      api("LEVYRAIL_COST_CURRENCY"),
    );
    // The other services do not carry it: the API and the worker are the two that read it.
    for (const name of ["levyrail-mcp", "levyrail-migrate", "levyrail-probe"])
      expect([name, valueOf(name, "LEVYRAIL_COST_CURRENCY")]).toEqual([name, undefined]);
  });

  it("LEVYRAIL_SANDBOX_BUDGET_MICROS is set on the API only, as whole micro-units the API accepts (ADR-014 §2.2)", () => {
    // A bigint of micro-units (hard rule 1), 1 to 1e15 as `micros` of loadAuthConfig reads it; the
    // API gives it to the propose call as the limit of the sandbox budget. The worker never reads it.
    const v = api("LEVYRAIL_SANDBOX_BUDGET_MICROS");
    expect(v).toMatch(/^[0-9]{1,16}$/);
    expect(BigInt(v) >= 1n && BigInt(v) <= 1_000_000_000_000_000n).toBe(true);
    expect(valueOf("levyrail-worker", "LEVYRAIL_SANDBOX_BUDGET_MICROS")).toBeUndefined();
  });

  it("the launch values are inside what the API accepts, and the sign-ups stay below their default", () => {
    expect(Number(api("LEVYRAIL_FREE_DAILY_ACTIONS"))).toBeGreaterThan(0);
    expect(Number(api("LEVYRAIL_FREE_DAILY_ACTIONS"))).toBe(100); // the maintainer's launch value of 25/12 (levyrail-ops #5 8065777461)
    expect(Number(api("LEVYRAIL_FREE_MAX_KEYS"))).toBe(10); // the maintainer's launch value of 25/12 (levyrail-ops #5 8068763527)
    expect(Number(api("LEVYRAIL_SIGNUPS_PER_IP_DAY"))).toBeLessThan(5); // default 5
    expect(api("LEVYRAIL_COST_CURRENCY")).toMatch(/^[A-Z]{3}$/);
    // Measured on staging (check W, issue #871): X-Forwarded-For is [client, Render edge], so the
    // client is the second entry from the right. 0 would count the changing socket, 1 the edge.
    expect(api("LEVYRAIL_TRUSTED_PROXY_HOPS")).toBe("2");
  });

  it("the connection pools fit the database (a conservative budget until max_connections is measured)", () => {
    const BUDGET = 60; // connections the application may hold; `show max_connections` is read on staging
    const apiPool = Number(api("LEVYRAIL_DB_POOL_MAX"));
    expect(apiPool).toBeGreaterThanOrEqual(1);
    expect(apiPool).toBeLessThanOrEqual(100); // the bound of apps/api/src/main.ts
    const AUTH_POOL = 3; // the sign-in pool of ADR-005a, small by decision
    const WORKER_POOL = 10; // pg's default until the worker reads LEVYRAIL_DB_POOL_MAX (issue #237)
    const JOBS = 2; // the release job and the nightly backup
    const OPERATOR = 5; // someone looking at the database
    expect(apiPool + AUTH_POOL + WORKER_POOL + JOBS + OPERATOR).toBeLessThanOrEqual(BUDGET);
    expect(Number(api("LEVYRAIL_REQUEST_TIMEOUT_MS"))).toBeGreaterThanOrEqual(1000);
    expect(Number(api("LEVYRAIL_REQUEST_TIMEOUT_MS"))).toBeLessThanOrEqual(60_000);
  });
});

describe("the static sites: one origin for the dashboard, security headers, no third party but Turnstile", () => {
  const header = (name: string, h: string) =>
    service(name)
      .headers?.filter((x) => x.name === h && x.path === "/*")
      .map((x) => x.value);

  it("nothing under /v1 is stored by a shared cache, whatever the API forgets to mark", () => {
    const rule = (service("levyrail-web").headers ?? []).filter(
      (x) => x.path === "/v1/*" && x.name === "Cache-Control",
    );
    expect(rule.map((x) => x.value)).toEqual(["no-store"]);
  });

  it("the client's confirmation page is never stored (ADR-034 §3.2), and no other page gets that rule by accident", () => {
    const rules = (service("levyrail-web").headers ?? []).filter((x) => x.name === "Cache-Control");
    expect(rules.map((x) => [x.path, x.value])).toEqual([
      ["/v1/*", "no-store"],
      ["/confirm", "no-store"],
    ]);
    // The path is the one the page answers on, and only that exact path.
    expect(readFileSync(resolve(root, "apps/web/src/confirm-link.ts"), "utf8")).toContain(
      'export const CONFIRM_PATH = "/confirm";',
    );
  });

  it("the dashboard rewrites the API paths to the API's own address, then falls back to the page", () => {
    const routes = service("levyrail-web").routes ?? [];
    expect(routes.map((r) => [r.type, r.source])).toEqual([
      ["rewrite", "/v1/*"],
      ["rewrite", "/public/*"],
      ["rewrite", "/.well-known/levyrail-receipt-keys.json"],
      ["rewrite", "/*"],
    ]);
    expect(routes[0]?.destination).toBe("https://levyrail-api.onrender.com/v1/*");
    expect(routes[1]?.destination).toBe("https://levyrail-api.onrender.com/public/*");
    expect(routes[2]?.destination).toBe(
      "https://levyrail-api.onrender.com/.well-known/levyrail-receipt-keys.json",
    );
    expect(routes[3]?.destination).toBe("/index.html");
    expect(service("levyrail-web").staticPublishPath).toBe("apps/web/dist");
    expect(service("levyrail-web").buildCommand).toContain("pnpm install --frozen-lockfile");
  });

  it("the dashboard build never runs `corepack enable` (Render's image has a read-only pnpm in /usr/bin)", () => {
    const cmd = service("levyrail-web").buildCommand ?? "";
    expect(cmd).not.toContain("corepack enable");
    expect(cmd).toContain("corepack pnpm install --frozen-lockfile --filter @levyrail/web...");
    expect(cmd).toContain("corepack pnpm --filter @levyrail/web build");
  });

  it("both sites send the same strict headers; only the dashboard may load Turnstile", () => {
    for (const name of ["levyrail-web", "levyrail-landing"]) {
      const [csp] = header(name, "Content-Security-Policy") ?? [];
      expect([name, csp]).toEqual([name, expect.stringContaining("frame-ancestors 'none'")]);
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).not.toMatch(/\*|unsafe-eval|http:/);
      // Nothing else may be added: an extra https origin is as dangerous as a wildcard.
      // `form-action` is taken out first: its exact value is pinned for both sites in the next test.
      expect(
        csp
          ?.replace(/form-action[^;]*;?/, "")
          .match(/https:\/\/[^\s;]+/g)
          ?.filter((o) => o !== "https://challenges.cloudflare.com") ?? [],
      ).toEqual([]);
      expect(header(name, "X-Content-Type-Options")).toEqual(["nosniff"]);
      expect(header(name, "Referrer-Policy")).toEqual(["no-referrer"]);
      expect(header(name, "Strict-Transport-Security")?.[0]).toMatch(/^max-age=\d{7,}/);
    }
    const [web] = header("levyrail-web", "Content-Security-Policy") ?? [];
    expect(web).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(web).toContain("frame-src https://challenges.cloudflare.com");
    const [landing] = header("levyrail-landing", "Content-Security-Policy") ?? [];
    expect(landing).not.toContain("cloudflare");
    expect(landing).not.toContain("script-src");
  });

  it("form-action: the dashboard may post to Google and GitHub for sign-in, the landing site to nothing", () => {
    // Chromium applies `form-action` to the redirect target of a form post, so the OAuth start form
    // (303 to the provider) needs the two provider origins; nothing else may be added to either site.
    const formAction = (name: string) =>
      (header(name, "Content-Security-Policy")?.[0] ?? "").match(
        /(?:^|;)\s*form-action ([^;]*)/,
      )?.[1];
    expect(formAction("levyrail-web")).toBe(
      "'self' https://accounts.google.com https://github.com",
    );
    expect(formAction("levyrail-landing")).toBe("'none'");
  });

  it("the dashboard may show an agency's https logo (F3 §3), and nothing else is widened", () => {
    const [web] = header("levyrail-web", "Content-Security-Policy") ?? [];
    const directives = Object.fromEntries(
      (web ?? "").split(";").map((d) => {
        const [name = "", ...sources] = d.trim().split(/\s+/);
        return [name, sources.join(" ")];
      }),
    );
    // Images only: any https address (the agency's own host), no http, no wildcard host.
    expect(directives["img-src"]).toBe("'self' data: https:");
    // The rest stays exactly as it was: no script, frame or connection beyond what Turnstile needs.
    expect(directives["script-src"]).toBe("'self' https://challenges.cloudflare.com");
    expect(directives["frame-src"]).toBe("https://challenges.cloudflare.com");
    expect(directives["connect-src"]).toBe("'self'");
    expect(directives["default-src"]).toBe("'self'");
    // Styles come from our own file only: React sets `style` props through the CSSOM, which a CSP does
    // not block, so no inline <style> or style="" attribute is needed (and none could be injected).
    expect(directives["style-src"]).toBe("'self'");
    // The landing site has no logo to show: its images stay as they are (it sends no img-src).
    const [landing] = header("levyrail-landing", "Content-Security-Policy") ?? [];
    expect(landing).not.toContain("img-src");
  });

  it("the address in the rewrites is the one Render gives a service with the API's name", () => {
    const api = service("levyrail-api").name;
    for (const r of service("levyrail-web").routes ?? [])
      if (r.destination.startsWith("https://"))
        expect(new URL(r.destination.replace("*", "x")).host).toBe(`${api}.onrender.com`);
  });
});

describe("the runbook asks for what the blueprint cannot do itself", () => {
  const runbook = read("docs/lev-005/runbook-staging.md");
  it("makes the check of the API's address a step that comes before anyone uses the dashboard", () => {
    expect(runbook).toMatch(/BẮT BUỘC trước khi ai dùng dashboard: kiểm tên API/);
    expect(runbook).toContain("Suspend `levyrail-web`");
    expect(runbook).toContain("https://levyrail-api.onrender.com");
  });
  it("turns Auto Sync off and says what a release does to the services Render does not redeploy", () => {
    expect(runbook).toContain("Auto Sync = No");
    expect(runbook).toContain("`levyrail-probe`**, **`levyrail-backup`**");
  });
  it("says that the first creation leaves api and worker unhealthy until a first release is made", () => {
    expect(runbook).toMatch(/Làm §2 đầy đủ ngay/);
  });
});

// The loaders of the services themselves read the environment that this file gives them: a
// variable that a service started to require (or to refuse) and that render.yaml does not provide
// fails here, not on the first release. Values Render generates are random 32 bytes, base64; the
// values the founder types (sync: false) are placeholders in the shape each loader accepts.
describe("the services' own configuration loaders accept what render.yaml gives them", () => {
  const typed: Record<string, string> = {
    DATABASE_URL:
      "postgres://levyrail_runtime:Runtime-password-0123456789ab@levyrail-db:5432/levyrail",
    // ADR-018a §2.1: the API checks the issuer's shape at start (an https origin), so the placeholder has one.
    LEVYRAIL_RECEIPT_ISSUER: "https://api.example.com",
  };
  const envOf = (name: string): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const v of vars(name)) {
      if (v.key === undefined) continue;
      if (v.value !== undefined) env[v.key] = v.value;
      else if (v.generateValue === true) env[v.key] = randomBytes(32).toString("base64");
      else if (v.fromDatabase?.property === "connectionString")
        env[v.key] =
          "postgres://levyrail_owner:Owner-password-0123456789abcd@levyrail-db:5432/levyrail";
      else if (v.sync === false)
        env[v.key] = typed[v.key] ?? `${v.key}-typed-by-the-founder-0123456789abcdef`;
    }
    return env;
  };

  it("the API starts: its configuration, and its sign-in settings with sign-up off", () => {
    const env = envOf("levyrail-api");
    const config = loadApiConfig(env);
    expect(config.poolMax).toBe(10);
    const auth = loadAuthConfig(env, "production", config.databaseUrl);
    // Sign-up needs a real e-mail provider and a human check (ADR-005 §2.13); the API refuses to
    // start with sign-up on and only the development senders, so it is off until there is one.
    // Sessions and rate limits stay live.
    expect(auth.signIn).toBeNull();
    expect(auth.trustedProxyHops).toBe(2); // measured on staging, check W (#871)
    expect(auth.limits.ipPerMinute).toBeGreaterThan(0);
  });

  it("with sign-up switched on and no provider the API refuses to start (why it is off)", () => {
    const env: Record<string, string> = {
      ...envOf("levyrail-api"),
      LEVYRAIL_SIGNUPS_ENABLED: "true",
    };
    expect(() => loadAuthConfig(env, "production", env.DATABASE_URL ?? "")).toThrow(
      /LEVYRAIL_EMAIL_PROVIDER/,
    );
  });

  it("the worker starts", () => {
    // The bot token and the dashboard origin are typed by the founder: values in the shape the
    // worker accepts, as for the database URL above.
    const config = loadWorkerConfig({
      ...envOf("levyrail-worker"),
      LEVYRAIL_TELEGRAM_BOT_TOKEN: "123456789:AAH-placeholder_0123456789abcdefghijklmn",
      LEVYRAIL_APP_ORIGIN: "https://app.example.com",
    });
    expect(config.env).toBe("production");
  });

  it("the release job accepts its configuration, and no runtime URL is on it", () => {
    const env = envOf("levyrail-migrate");
    const config = loadMigrateConfig(env);
    expect(config.runtimeRole).toBe("levyrail_runtime");
    expect(env.DATABASE_URL).toBeUndefined();
  });
});

describe("the probe accepts the address the blueprint and the runbook give it", () => {
  it("the origin of the dashboard's rewrite is a valid LEVYRAIL_PROBE_API_URL, and the runbook names the same one", () => {
    const destination = (blueprint.services.find((s) => s.name === "levyrail-web")?.routes ?? [])
      .map((r) => r.destination)
      .find((d) => d.startsWith("https://"));
    const origin = new URL(destination ?? "https://missing.invalid").origin;
    expect(probeUrl({ LEVYRAIL_PROBE_API_URL: origin }).origin).toBe(origin);
    expect(read("docs/lev-005/runbook-staging.md")).toContain(origin);
    // the probe's other variable is not a value the blueprint carries: it is entered by hand
    expect(valueOf("levyrail-probe", "LEVYRAIL_PROBE_API_URL")).toBeUndefined();
  });
});
