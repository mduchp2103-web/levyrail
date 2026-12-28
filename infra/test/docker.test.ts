// Deploy spec §2 (docs/lev-005/deploy-spec.md): the images and the Compose services.
// Static checks always run; `docker compose config` runs when the Docker CLI is there (it needs no
// daemon); a real image build runs only with LEVYRAIL_TEST_DOCKER_BUILD=1 (minutes, needs a daemon).
// Two-tenant data: N/A (no tenant data; configuration files only).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");

interface Stage {
  readonly name: string;
  readonly lines: readonly string[];
}
/** The stages of a Dockerfile; instructions only (comments and blank lines dropped). */
function stagesOf(text: string): Stage[] {
  const stages: { name: string; lines: string[] }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const from = /^FROM\s+\S+(?:\s+AS\s+(\S+))?$/i.exec(line);
    const current = stages.at(-1);
    if (from !== null) stages.push({ name: from[1] ?? "(last)", lines: [] });
    else if (current !== undefined && line !== "" && !line.startsWith("#"))
      current.lines.push(line);
  }
  return stages;
}

// One Dockerfile per service: a Render Blueprint has no build-target field (schema of 30/11/2026),
// so the last stage of the file is what Render builds, and Compose builds the same file.
const FILES: Record<
  string,
  { app: string; pkg: string; infra: string[]; infraFilter?: string; trimmed?: boolean }
> = {
  // The API image also carries the release checks that run as one-off jobs on it with the runtime
  // role (rls-smoke, roles-report, outbound) and the seed manifest they read (deploy spec §8). It
  // takes the whole of infra/, trimmed of what it does not run, so that it builds whichever of
  // those scripts have been merged.
  api: {
    app: "api",
    pkg: "@levyrail/api",
    infra: ["/app/infra"],
    infraFilter: "@levyrail/infra...",
    trimmed: true,
  },
  worker: {
    app: "worker",
    pkg: "@levyrail/worker",
    infra: ["/app/infra/package.json", "/app/infra/node_modules"],
  },
  // The migration job (its CMD) and the scripts of infra/ that run in the same image.
  tools: {
    app: "migrate",
    pkg: "@levyrail/migrate",
    infra: ["/app/infra"],
    trimmed: true,
  },
};

describe("infra/docker/*.Dockerfile", () => {
  for (const [name, { app, pkg, infra: infraSources, infraFilter, trimmed }] of Object.entries(
    FILES,
  ))
    describe(`${name}.Dockerfile`, () => {
      const text = read(`infra/docker/${name}.Dockerfile`);
      const stages = stagesOf(text);
      const [install, run] = stages;

      it("has an install stage and a run stage, which is the last one", () => {
        expect(stages.map((s) => s.name)).toEqual(["install", "(last)"]);
      });

      it("installs production dependencies of its own package and tsx, from the lockfile", () => {
        const lines = install?.lines ?? [];
        const at = lines.findIndex((l) => l.startsWith("RUN pnpm install"));
        const base = `RUN pnpm install --frozen-lockfile --prod --filter "${pkg}..." --filter "${infraFilter ?? "@levyrail/infra"}"`;
        if (trimmed === true) {
          // The image carries the scripts of infra/ it runs, not its tests, images or backup scripts.
          expect(lines[at]).toBe(`${base} \\`);
          expect(lines[at + 1]).toBe(
            "&& rm -rf infra/test infra/docker infra/backup infra/landing",
          );
        } else expect(lines[at]).toBe(base);
        expect((JSON.parse(read(`apps/${app}/package.json`)) as { name: string }).name).toBe(pkg);
        // tsx is a dependency of the infra package at the version the lockfile resolves for the root
        // devDependency (so the build runs what CI tested), and no image installs it on its own.
        const infra = JSON.parse(read("infra/package.json")) as {
          dependencies: Record<string, string>;
        };
        const lock = parse(read("pnpm-lock.yaml")) as {
          importers: Record<string, { devDependencies?: Record<string, { version: string }> }>;
        };
        expect(infra.dependencies.tsx).toBe(
          lock.importers["."]?.devDependencies?.tsx?.version.split("(")[0],
        );
        expect(text).not.toMatch(/npm install[^\n]*tsx/);
      });

      it("runs one existing TypeScript entry point as the unprivileged user, root owning the code", () => {
        const lines = run?.lines ?? [];
        expect(lines.filter((l) => l.startsWith("USER "))).toEqual(["USER node"]);
        expect(lines.filter((l) => l.startsWith("CMD "))).toEqual([
          `CMD ["node", "--import", "/app/infra/node_modules/tsx/dist/loader.mjs", "apps/${app}/src/main.ts"]`,
        ]);
        expect(lines.findIndex((l) => l.startsWith("CMD "))).toBeGreaterThan(
          lines.findIndex((l) => l.startsWith("USER ")),
        );
        expect(lines).toContain("ENV PATH=/app/infra/node_modules/.bin:$PATH");
        expect(existsSync(resolve(root, `apps/${app}/src/main.ts`))).toBe(true);
        // Nothing the user can write: no --chown on any copy.
        expect(text).not.toMatch(/--chown/);
      });

      it("copies only from the install stage and carries no other app's code", () => {
        const copies = (run?.lines ?? []).filter((l) => l.startsWith("COPY "));
        for (const l of copies) expect(l).toMatch(/^COPY --from=install /);
        const sources = copies.flatMap((l) =>
          l.replace("COPY --from=install ", "").split(/\s+/).slice(0, -1),
        );
        expect(sources.sort()).toEqual(
          [
            "/app/package.json",
            "/app/pnpm-workspace.yaml",
            "/app/tsconfig.base.json",
            "/app/node_modules",
            "/app/packages",
            `/app/apps/${app}`,
            ...infraSources,
          ].sort(),
        );
      });

      it("pins the versions the repository pins", () => {
        const node = /^ARG NODE_IMAGE=node:(\d+)-/m.exec(text)?.[1];
        expect(node).toBe(read(".nvmrc").trim());
        const pnpm = /^ARG PNPM_VERSION=(\S+)$/m.exec(text)?.[1];
        const manager = (JSON.parse(read("package.json")) as { packageManager: string })
          .packageManager;
        expect(`pnpm@${String(pnpm)}`).toBe(manager);
      });

      it("holds no secret, no remote download and no .env", () => {
        const code = stages.flatMap((s) => s.lines).join("\n");
        expect(code).not.toMatch(/^\s*(ARG|ENV)\s+\S*(SECRET|PASSWORD|TOKEN|KEY|URL)\S*/im);
        expect(code).not.toMatch(/^\s*ADD\s/m);
        expect(code).not.toMatch(/--mount=type=secret/);
        expect(code).not.toMatch(/\.env\b(?!\.example)/);
        expect(code).not.toMatch(/NODE_EXTRA_CA_CERTS|LEVYRAIL_DEV_/);
      });
    });

  it("has one file per service the compose file and the blueprint build", () => {
    expect(
      readdirSync(resolve(root, "infra/docker"))
        .filter((f) => f.endsWith(".Dockerfile"))
        .sort(),
    ).toEqual(
      Object.keys(FILES)
        .map((n) => `${n}.Dockerfile`)
        .sort(),
    );
  });
});

/**
 * Docker's .dockerignore matching: patterns from the context root, `**` crosses directories, the
 * last matching rule wins, `!` re-includes, and a pattern also covers everything under a match.
 */
function toRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (pattern.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}(?:/.*)?$`);
}
function ignored(path: string, rules: readonly string[]): boolean {
  let result = false;
  for (const rule of rules) {
    const negate = rule.startsWith("!");
    if (toRegExp(negate ? rule.slice(1) : rule).test(path)) result = !negate;
  }
  return result;
}

describe(".dockerignore", () => {
  const rules = read(".dockerignore")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

  it("keeps state and secrets out of the build context", () => {
    for (const path of [
      ".git/config",
      "node_modules/x/index.js",
      "apps/worker/node_modules/pg/index.js",
      "infra/.env",
      "apps/worker/.env.production",
      "infra/.seed/run.1/site-a.txt",
      "infra/.backups/levyrail.dump.gpg",
      "packages/db/debug.log",
      "apps/migrate/server.pem",
      "packages/x/private.key",
    ])
      expect([path, ignored(path, rules)]).toEqual([path, true]);
    // The example file is the one .env that travels.
    expect(ignored("infra/.env.example", rules)).toBe(false);
  });

  it("re-includes nothing but the example file", () => {
    expect(rules.filter((r) => r.startsWith("!"))).toEqual(["!**/.env.example"]);
  });

  it("does not exclude anything the images are built from", () => {
    for (const path of [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      ".nvmrc",
      "packages/db/package.json",
      "packages/db/src/index.ts",
      "packages/db/drizzle/meta/_journal.json",
      "packages/db/drizzle/0001_init.sql",
      "packages/assets/registry/index.json",
      "packages/contracts/src/index.ts",
      "apps/worker/package.json",
      "apps/worker/src/main.ts",
      "apps/migrate/package.json",
      "apps/migrate/src/main.ts",
      "apps/api/src/main.ts",
      "infra/package.json",
    ])
      expect([path, ignored(path, rules)]).toEqual([path, false]);
  });
});

interface Service {
  build?: { context: string; dockerfile: string };
  environment?: Record<string, unknown>;
  ports?: string[];
  volumes?: unknown[];
  depends_on?: Record<string, { condition: string }>;
  profiles?: string[];
  privileged?: boolean;
  network_mode?: string;
  stop_grace_period?: string;
  restart?: string;
}
// merge: true expands the shared `<<: *action-control-env` block: the checks see what a service gets.
const compose = parse(read("infra/docker-compose.yml"), { merge: true }) as {
  services: Record<string, Service>;
};
const service = (name: string): Service => {
  const s = compose.services[name];
  if (s === undefined) throw new Error(`no service ${name}`);
  return s;
};

describe("infra/docker-compose.yml, profile action-control", () => {
  it("builds worker and migrate from the shared Dockerfiles", () => {
    for (const [name, file] of [
      ["api", "api.Dockerfile"],
      ["worker", "worker.Dockerfile"],
      ["migrate", "tools.Dockerfile"],
    ] as const) {
      const s = service(name);
      expect(s.profiles).toEqual(["action-control"]);
      expect(s.build).toEqual({ context: "..", dockerfile: `infra/docker/${file}` });
      expect(
        existsSync(resolve(root, "infra", s.build?.context ?? "", s.build?.dockerfile ?? "")),
      ).toBe(true);
    }
  });

  it("runs migrate to completion before api and worker start", () => {
    expect(service("migrate").depends_on?.postgres?.condition).toBe("service_healthy");
    for (const name of ["api", "worker"])
      expect(service(name).depends_on?.migrate?.condition).toBe("service_completed_successfully");
  });

  it("gives the worker time to finish a job before a stop kills it, and restarts it on failure", () => {
    // 2 x the CMS deadline (15 s by default) + 5 s = 35 s is the longest a job runs.
    expect(Number.parseInt(service("worker").stop_grace_period ?? "0", 10)).toBeGreaterThanOrEqual(
      45,
    );
    expect(service("worker").restart).toMatch(/^on-failure/);
    expect(service("migrate").restart).toBe("no");
  });

  it("the API answers on loopback only and is healthy when /ready is", () => {
    const api = service("api") as Service & { healthcheck?: { test: string[] } };
    expect(api.ports).toEqual(["127.0.0.1:${LEVYRAIL_API_PORT:-8080}:8080"]);
    expect(api.healthcheck?.test.join(" ")).toContain("http://127.0.0.1:8080/ready");
    expect(String(api.environment?.PORT)).toBe("8080");
    expect(String(api.environment?.LEVYRAIL_API_KEY_PEPPER)).toBe("${LEVYRAIL_API_KEY_PEPPER:-}");
  });

  it("keeps the two database URLs apart: owner on migrate only, runtime role elsewhere", () => {
    for (const name of Object.keys(compose.services)) {
      const env = service(name).environment ?? {};
      if (name === "migrate") {
        expect(String(env.MIGRATION_DATABASE_URL)).toMatch(
          /^postgres:\/\/levyrail:\$\{POSTGRES_PASSWORD/,
        );
        expect(env).not.toHaveProperty("DATABASE_URL");
      } else {
        expect([name, Object.keys(env)]).toEqual([
          name,
          expect.not.arrayContaining(["MIGRATION_DATABASE_URL"]),
        ]);
        expect([name, Object.keys(env)]).toEqual([
          name,
          expect.not.arrayContaining(["LEVYRAIL_RUNTIME_ROLE_PASSWORD"]),
        ]);
      }
    }
    // The worker has its own login (ADR-015 §2.4): the API's may not be in its group.
    expect(String(service("api").environment?.DATABASE_URL)).toMatch(
      /^postgres:\/\/levyrail_runtime:\$\{LEVYRAIL_RUNTIME_ROLE_PASSWORD/,
    );
    expect(String(service("worker").environment?.DATABASE_URL)).toMatch(
      /^postgres:\/\/levyrail_worker_runtime:\$\{LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD/,
    );
  });

  it("never carries the development CA or hosts into the migration job", () => {
    const migrate = service("migrate");
    for (const name of ["NODE_EXTRA_CA_CERTS", "LEVYRAIL_DEV_PRIVATE_HOSTS"])
      expect(migrate.environment ?? {}).not.toHaveProperty(name);
    expect(migrate.volumes).toBeUndefined();
  });

  it("publishes ports on loopback only, no privileged mode, no host network, no literal password", () => {
    for (const [name, s] of Object.entries(compose.services)) {
      for (const port of s.ports ?? [])
        expect([name, port]).toEqual([name, expect.stringMatching(/^127\.0\.0\.1:/)]);
      expect([name, s.privileged]).toEqual([name, undefined]);
      expect([name, s.network_mode]).toEqual([name, undefined]);
      for (const [key, value] of Object.entries(s.environment ?? {})) {
        // After merging, every value is a plain scalar: say so before looking at it.
        expect([key, typeof value]).toEqual([
          key,
          expect.stringMatching(/^(string|number|boolean)$/),
        ]);
        const text = String(value);
        // A URL with a password must take it from a variable; a secret-named variable too.
        expect([key, text]).toEqual([
          key,
          expect.not.stringMatching(/:\/\/[^:@/\s]+:(?!\$\{)[^@\s]+@/),
        ]);
        if (/PASSWORD|SECRET|TOKEN|API_KEY/.test(key))
          expect([key, text]).toEqual([key, expect.stringContaining("${")]);
      }
    }
  });
});

const hasCompose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;
const composeConfig = (profile: string[], env: Record<string, string>) =>
  spawnSync(
    "docker",
    ["compose", "-f", "infra/docker-compose.yml", ...profile, "config", "--format", "json"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        POSTGRES_PASSWORD: "pgpass0000",
        WORDPRESS_DB_PASSWORD: "wppass0000",
        MARIADB_ROOT_PASSWORD: "rootpass0000",
        LEVYRAIL_ENV: "development",
        NODE_EXTRA_CA_CERTS: "/run/levyrail/dev-ca.crt",
        LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost",
        LEVYRAIL_DEV_CA_PATH: resolve(root, "infra/.seed/https/ca.crt"),
        ...env,
      },
    },
  );

describe.skipIf(!hasCompose)("docker compose config (no daemon needed)", () => {
  it("resolves the action-control profile and gives each service only its own database URL", () => {
    const run = composeConfig(["--profile", "action-control"], {
      LEVYRAIL_RUNTIME_ROLE_PASSWORD: "rolepass0000",
      LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: "workpass0000",
    });
    expect([run.status, run.stderr.slice(0, 300)]).toEqual([0, expect.any(String)]);
    const resolved = JSON.parse(run.stdout) as { services: Record<string, Service> };
    expect(resolved.services.worker?.environment?.DATABASE_URL).toBe(
      "postgres://levyrail_worker_runtime:workpass0000@postgres:5432/levyrail",
    );
    expect(resolved.services.migrate?.environment?.MIGRATION_DATABASE_URL).toBe(
      "postgres://levyrail:pgpass0000@postgres:5432/levyrail",
    );
    for (const [name, s] of Object.entries(resolved.services)) {
      const keys = Object.keys(s.environment ?? {});
      if (name === "migrate") expect(keys).not.toContain("DATABASE_URL");
      else
        expect([name, keys]).toEqual([
          name,
          expect.not.arrayContaining(["MIGRATION_DATABASE_URL"]),
        ]);
    }
  });

  it("the default stack (WordPress, no profile) still resolves without the runtime role password", () => {
    const run = composeConfig([], {});
    expect([run.status, run.stderr.slice(0, 300)]).toEqual([0, expect.any(String)]);
    const names = Object.keys(
      (JSON.parse(run.stdout) as { services: Record<string, unknown> }).services,
    );
    expect(names).not.toContain("worker");
    expect(names).not.toContain("migrate");
  });
});

// The image builds themselves: opt in (needs a Docker daemon and minutes). C6's end-to-end stack
// builds the same files; run this once when a Dockerfile changes.
describe.skipIf(process.env.LEVYRAIL_TEST_DOCKER_BUILD !== "1")("image builds (opt-in)", () => {
  for (const [name, expected] of [
    ["api", "DATABASE_URL is required"],
    ["worker", "DATABASE_URL is required"],
    ["tools", "MIGRATION_DATABASE_URL is required"],
  ] as const)
    it(`${name}: builds, runs as a non-root user, and a production start with no database URL refuses cleanly`, () => {
      const tag = `levyrail-${name}:test`;
      const build = spawnSync(
        "docker",
        ["build", "-f", `infra/docker/${name}.Dockerfile`, "-t", tag, "."],
        { cwd: root, encoding: "utf8" },
      );
      expect(build.status).toBe(0);
      const run = spawnSync("docker", ["run", "--rm", "-e", "LEVYRAIL_ENV=production", tag], {
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(expected);
      const user = spawnSync("docker", ["run", "--rm", "--entrypoint", "id", tag, "-u"], {
        encoding: "utf8",
      });
      expect(user.stdout.trim()).not.toBe("0");
    }, 600_000);
});
