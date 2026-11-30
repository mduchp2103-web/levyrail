// Deploy spec §2 (docs/lev-005/deploy-spec.md): the images and the Compose services.
// Static checks always run; `docker compose config` runs when the Docker CLI is there (it needs no
// daemon); a real image build runs only with LEVYRAIL_TEST_DOCKER_BUILD=1 (minutes, needs a daemon).
// Two-tenant data: N/A (no tenant data; configuration files only).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");

interface Stage {
  readonly name: string;
  readonly lines: readonly string[];
}
function stagesOf(text: string): Stage[] {
  const stages: { name: string; lines: string[] }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const from = /^FROM\s+\S+\s+AS\s+(\S+)$/i.exec(line);
    const current = stages.at(-1);
    if (from?.[1] !== undefined) stages.push({ name: from[1], lines: [] });
    else if (current !== undefined && line !== "" && !line.startsWith("#"))
      current.lines.push(line);
  }
  return stages;
}

const dockerfile = read("infra/docker/Dockerfile");
const stages = stagesOf(dockerfile);
const finals = stages.filter((s) => s.lines.some((l) => l.startsWith("CMD ")));

// What each final target runs: the app directory it may carry and the package it installs.
const TARGETS: Record<string, { app: string; pkg: string }> = {
  worker: { app: "worker", pkg: "@levyrail/worker" },
  tools: { app: "migrate", pkg: "@levyrail/migrate" },
};

describe("infra/docker/Dockerfile", () => {
  it("has exactly the final targets the compose file and the blueprint use", () => {
    expect(finals.map((s) => s.name)).toEqual(Object.keys(TARGETS));
  });

  for (const [target, { app, pkg }] of Object.entries(TARGETS))
    describe(`target ${target}`, () => {
      const stage = stages.find((s) => s.name === target);
      const install = stages.find((s) => s.name === `${target}-install`);

      it("runs one existing TypeScript entry point as the unprivileged user", () => {
        expect(stage?.lines).toContain("USER node");
        const cmds = (stage?.lines ?? []).filter((l) => l.startsWith("CMD "));
        expect(cmds).toEqual([`CMD ["tsx", "apps/${app}/src/main.ts"]`]);
        expect(existsSync(resolve(root, `apps/${app}/src/main.ts`))).toBe(true);
      });

      it("installs production dependencies of its own package only, from the lockfile", () => {
        expect(install?.lines).toContain(
          `RUN pnpm install --frozen-lockfile --prod --filter "${pkg}..."`,
        );
        const manifest = JSON.parse(read(`apps/${app}/package.json`)) as { name: string };
        expect(manifest.name).toBe(pkg);
      });

      it("carries no other app's code", () => {
        const copied = (stage?.lines ?? []).filter((l) => l.startsWith("COPY "));
        const apps = copied.flatMap((l) =>
          [...l.matchAll(/\/app\/apps\/([a-z]+)/g)].map((m) => m[1]),
        );
        expect(apps).toEqual([app]);
      });
    });

  it("pins the versions the repository pins", () => {
    const node = /^ARG NODE_IMAGE=node:(\d+)-/m.exec(dockerfile)?.[1];
    expect(node).toBe(read(".nvmrc").trim());
    const pnpm = /^ARG PNPM_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    const manager = (JSON.parse(read("package.json")) as { packageManager: string }).packageManager;
    expect(`pnpm@${String(pnpm)}`).toBe(manager);
    const tsx = /^ARG TSX_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    const lock = parse(read("pnpm-lock.yaml")) as {
      importers: Record<string, { devDependencies?: Record<string, { version: string }> }>;
    };
    expect(lock.importers["."]?.devDependencies?.tsx?.version.split("(")[0]).toBe(tsx);
  });

  it("holds no secret, no remote download and no .env", () => {
    // Instructions only: the comments may say what they keep out.
    const code = dockerfile
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/^\s*(ARG|ENV)\s+\S*(SECRET|PASSWORD|TOKEN|KEY|URL)\S*/im);
    expect(code).not.toMatch(/^\s*ADD\s/m);
    expect(code).not.toMatch(/\.env\b(?!\.example)/);
    expect(code).not.toMatch(/NODE_EXTRA_CA_CERTS|LEVYRAIL_DEV_/);
  });
});

describe(".dockerignore", () => {
  const lines = read(".dockerignore")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

  it("keeps state and secrets out of the build context", () => {
    for (const must of [
      "**/node_modules",
      ".git",
      "**/.env",
      "**/.env.*",
      "**/.seed",
      "**/.backups",
    ])
      expect(lines).toContain(must);
  });

  it("does not exclude what the images are built from", () => {
    const needed = [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      "packages",
      "apps/worker",
      "apps/migrate",
      "apps/api",
    ];
    for (const path of needed)
      expect(
        lines.filter((l) => !l.startsWith("!") && (l === path || path.startsWith(`${l}/`))),
      ).toEqual([]);
  });
});

interface Service {
  build?: { context: string; dockerfile: string; target: string };
  environment?: Record<string, string>;
  ports?: string[];
  depends_on?: Record<string, { condition: string }>;
  profiles?: string[];
  privileged?: boolean;
  network_mode?: string;
}
const compose = parse(read("infra/docker-compose.yml")) as { services: Record<string, Service> };
const service = (name: string): Service => {
  const s = compose.services[name];
  if (s === undefined) throw new Error(`no service ${name}`);
  return s;
};

describe("infra/docker-compose.yml, profile action-control", () => {
  it("builds worker and migrate from the shared Dockerfile", () => {
    for (const [name, target] of [
      ["worker", "worker"],
      ["migrate", "tools"],
    ] as const) {
      const s = service(name);
      expect(s.profiles).toEqual(["action-control"]);
      expect(s.build).toEqual({
        context: "..",
        dockerfile: "infra/docker/Dockerfile",
        target,
      });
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

  it("keeps the two database URLs apart: owner on migrate only, runtime role elsewhere", () => {
    const migrate = service("migrate").environment ?? {};
    expect(migrate.MIGRATION_DATABASE_URL).toMatch(/^postgres:\/\/levyrail:\$\{POSTGRES_PASSWORD/);
    expect(migrate).not.toHaveProperty("DATABASE_URL");
    for (const name of ["api", "worker"]) {
      const env = service(name).environment ?? {};
      expect(env.DATABASE_URL).toMatch(
        /^postgres:\/\/levyrail_runtime:\$\{LEVYRAIL_RUNTIME_ROLE_PASSWORD/,
      );
      expect(env).not.toHaveProperty("MIGRATION_DATABASE_URL");
    }
  });

  it("never carries the development CA or hosts into the migration job", () => {
    const env = service("migrate").environment ?? {};
    for (const name of ["NODE_EXTRA_CA_CERTS", "LEVYRAIL_DEV_PRIVATE_HOSTS"])
      expect(env).not.toHaveProperty(name);
  });

  it("publishes ports on loopback only, no privileged mode, no host network, no literal password", () => {
    for (const [name, s] of Object.entries(compose.services)) {
      for (const port of s.ports ?? [])
        expect([name, port]).toEqual([name, expect.stringMatching(/^127\.0\.0\.1:/)]);
      expect([name, s.privileged]).toEqual([name, undefined]);
      expect([name, s.network_mode]).toEqual([name, undefined]);
      for (const [key, value] of Object.entries(s.environment ?? {})) {
        // A URL with a password must take it from a variable; a secret-named variable too.
        expect([key, value]).toEqual([
          key,
          expect.not.stringMatching(/:\/\/[^:@/\s]+:(?!\$\{)[^@\s]+@/),
        ]);
        if (/PASSWORD|SECRET|TOKEN|API_KEY/.test(key))
          expect([key, value]).toEqual([key, expect.stringContaining("${")]);
      }
    }
  });
});

const hasCompose = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasCompose)("docker compose config (no daemon needed)", () => {
  it("resolves with the documented variables and gives worker the runtime role URL", () => {
    const run = spawnSync(
      "docker",
      [
        "compose",
        "-f",
        "infra/docker-compose.yml",
        "--profile",
        "action-control",
        "config",
        "--format",
        "json",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          POSTGRES_PASSWORD: "pgpass0000",
          WORDPRESS_DB_PASSWORD: "wppass0000",
          MARIADB_ROOT_PASSWORD: "rootpass0000",
          LEVYRAIL_RUNTIME_ROLE_PASSWORD: "rolepass0000",
          LEVYRAIL_ENV: "development",
          NODE_EXTRA_CA_CERTS: "/run/levyrail/dev-ca.crt",
          LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost",
          LEVYRAIL_DEV_CA_PATH: resolve(root, "infra/.seed/https/ca.crt"),
        },
      },
    );
    expect(run.status).toBe(0);
    const resolved = JSON.parse(run.stdout) as { services: Record<string, Service> };
    expect(resolved.services.worker?.environment?.DATABASE_URL).toBe(
      "postgres://levyrail_runtime:rolepass0000@postgres:5432/levyrail",
    );
    expect(resolved.services.migrate?.environment?.MIGRATION_DATABASE_URL).toBe(
      "postgres://levyrail:pgpass0000@postgres:5432/levyrail",
    );
  });
});

// The image builds themselves: opt in (needs a Docker daemon and minutes). C6's end-to-end stack
// builds the same targets; run this once when the Dockerfile changes.
describe.skipIf(process.env.LEVYRAIL_TEST_DOCKER_BUILD !== "1")("image builds (opt-in)", () => {
  for (const [target, expected] of [
    ["worker", "DATABASE_URL is required"],
    ["tools", "MIGRATION_DATABASE_URL is required"],
  ] as const)
    it(`${target}: builds, and a production start with no database URL refuses cleanly`, () => {
      const tag = `levyrail-${target}:test`;
      const build = spawnSync(
        "docker",
        ["build", "-f", "infra/docker/Dockerfile", "--target", target, "-t", tag, "."],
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
