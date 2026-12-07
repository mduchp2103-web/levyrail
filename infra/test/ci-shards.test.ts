// Sharded CI (founder, #278 7466792519 item 1, 7/12/2026): a PR labelled `core` and every push to
// main run the whole suite in parallel jobs (infra/ci/shards.ts), and `check`, the required status
// check, waits for them (infra/ci/wait-shards.sh). No PostgreSQL needed: configuration and shell
// scripts, run with a fake `gh`. Two-tenant data: N/A.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ARCHIVED, REST, SHARDS, shardArgs, shardNames } from "../ci/shards.js";
import { ARCHIVED_TESTS } from "../ci/scope.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string): string => readFileSync(join(REPO, p), "utf8");

describe("the shards", () => {
  it("the archived list is the one of scope.ts, and every named directory is a package with a test script", () => {
    expect([...ARCHIVED].sort()).toEqual([...ARCHIVED_TESTS].sort());
    const seen = new Set<string>();
    for (const [name, dirs] of Object.entries(SHARDS)) {
      for (const d of dirs) {
        expect(seen.has(d), `${d} is in two shards`).toBe(false);
        seen.add(d);
        const pkg = JSON.parse(read(`${d}/package.json`)) as { scripts?: Record<string, string> };
        expect(pkg.scripts?.test, `${name}: ${d} has no test script`).toBeDefined();
        expect(ARCHIVED).not.toContain(d);
      }
    }
    expect(shardNames()).toEqual([...Object.keys(SHARDS), REST]);
  });

  it("the shards are a partition: every package that runs tests in CI is in exactly one shard", () => {
    const selected = (args: string[]): string[] => {
      const out = execFileSync("pnpm", ["-r", "list", "--depth", "-1", "--json", ...args], {
        cwd: REPO,
        encoding: "utf8",
      });
      return (JSON.parse(out) as { path: string }[]).map((p) => p.path.replace(`${REPO}/`, ""));
    };
    const everything = selected(["--filter", "!levyrail"]).filter(
      (p) => !ARCHIVED.includes(p) && p !== REPO,
    );
    const counts = new Map<string, number>();
    for (const name of shardNames())
      for (const p of selected(shardArgs(name))) counts.set(p, (counts.get(p) ?? 0) + 1);
    expect([...counts.entries()].filter(([, n]) => n !== 1)).toEqual([]);
    expect([...counts.keys()].sort()).toEqual([...everything].sort());
    // the safety suites and the heaviest packages are in some shard (CLAUDE.md, founder 30/11)
    for (const must of ["tests/critical", "tests/adversarial", "apps/api", "packages/db"])
      expect(counts.has(must), must).toBe(true);
  });

  it("the arguments have no space, quote or glob character (the workflow does not quote them)", () => {
    for (const name of shardNames())
      for (const a of shardArgs(name)) expect(a).toMatch(/^[A-Za-z0-9!./_@-]+$/);
    const cli = execFileSync("node", ["infra/ci/shards.ts", "args", "api"], {
      cwd: REPO,
      encoding: "utf8",
    });
    expect(cli.trim()).toBe("--filter ./apps/api");
    expect(
      execFileSync("node", ["infra/ci/shards.ts", "names"], { cwd: REPO, encoding: "utf8" }),
    ).toBe(`${shardNames().join("\n")}\n`);
  });
});

interface Step {
  id?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
}
interface Job {
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  strategy?: { "fail-fast"?: boolean; matrix: { shard: string[] } };
  steps: Step[];
}
const workflow = parse(read(".github/workflows/ci.yml")) as {
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};

describe("ci.yml wiring of the shards", () => {
  const { check, plan, tests } = workflow.jobs;

  it("check stays the one required status check and waits for the shards as its last step", () => {
    expect(Object.keys(workflow.jobs).sort()).toEqual(["check", "plan", "tests"]);
    expect(workflow.permissions.actions).toBe("read"); // wait-shards.sh lists this run's jobs
    const last = check?.steps.at(-1);
    expect(last?.run).toMatch(/infra\/ci\/wait-shards\.sh/);
    expect(last?.if?.trim()).toBe("steps.scope.outputs.sharded == 'true'");
    expect(last?.env?.GH_TOKEN).toBe("${{ github.token }}");
  });

  it("the serial full test step of check does not run when the run is sharded", () => {
    const serial = check?.steps.filter((s) => /pnpm -r[^\n]*\btest\b/.test(s.run ?? "")) ?? [];
    const full = serial.find((s) => /mode == 'full'/.test(s.if ?? ""));
    expect(full?.if).toContain("steps.scope.outputs.sharded != 'true'");
    // PostgreSQL of check starts only for a run that tests in check
    const pg = check?.steps.find((s) => s.id === "scope");
    expect(pg?.run).toMatch(/sharded/);
  });

  it("plan and tests: same draft rule as check, one job per shard, PostgreSQL 17 and DATABASE_URL", () => {
    expect(plan?.if).toBe(check?.if);
    expect(plan?.outputs?.sharded).toBe("${{ steps.plan.outputs.sharded }}");
    expect(tests?.needs).toBe("plan");
    expect(tests?.if?.trim()).toBe("needs.plan.outputs.sharded == 'true'");
    expect(tests?.strategy?.matrix.shard).toEqual(shardNames());
    expect(tests?.strategy?.["fail-fast"]).toBe(false); // every failing shard is reported, not the first
    const run = tests?.steps.find((s) => /pnpm -r/.test(s.run ?? ""));
    expect(run?.run).toMatch(/infra\/ci\/shards\.ts args "\$SHARD"/);
    expect(run?.env?.SHARD).toBe("${{ matrix.shard }}");
    expect(run?.env?.DATABASE_URL).toMatch(/^postgres:\/\/postgres:postgres@localhost:5432\//);
    expect(JSON.stringify(tests?.steps)).toContain("postgres:17");
    // the plan step is infra/ci/shard-plan.sh with the label of the PR
    const p = plan?.steps.find((s) => s.id === "plan");
    expect(p?.run).toMatch(/infra\/ci\/shard-plan\.sh/);
    expect(p?.env?.CORE).toBe("${{ contains(github.event.pull_request.labels.*.name, 'core') }}");
  });
});

// ---- the two scripts, with a fake `gh` -----------------------------------------------------
let dir = "";
const gh = (body: string): void => {
  const f = join(dir, "bin/gh");
  writeFileSync(f, `#!/bin/sh\n${body}\n`);
  chmodSync(f, 0o755);
};
const run = (script: string, env: Record<string, string>) =>
  spawnSync("bash", [script], {
    cwd: REPO,
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "o/r",
      ...env,
    },
    encoding: "utf8",
  });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "shards-"));
  execFileSync("mkdir", ["-p", join(dir, "bin")]);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("infra/ci/shard-plan.sh", () => {
  const files = (list: string[]): void => {
    gh(`printf '%s\\n' ${list.map((f) => `'${f}'`).join(" ")}`);
  };
  const plan = (env: Record<string, string>) => run("infra/ci/shard-plan.sh", env).stdout.trim();
  const push = { EVENT: "push", BEFORE: "abc", AFTER: "def" };
  const pr = { EVENT: "pull_request", PR: "7" };

  it("a push to main with code is sharded; a docs-only push is not", () => {
    files(["apps/api/src/app.ts"]);
    expect(plan(push)).toBe("sharded=true");
    files(["docs/progress/x.md"]);
    expect(plan(push)).toBe("sharded=false");
  });

  it("a PR is sharded only with the core label and a change that is not docs only", () => {
    files(["packages/db/src/schema.ts"]);
    expect(plan({ ...pr, CORE: "true" })).toBe("sharded=true");
    expect(plan({ ...pr, CORE: "false" })).toBe("sharded=false");
    files(["docs/adr/ADR-001.md"]);
    expect(plan({ ...pr, CORE: "true" })).toBe("sharded=false");
  });

  it("any failure answers false, so the serial full run of check still tests", () => {
    gh("exit 1");
    expect(plan({ ...pr, CORE: "true" })).toBe("sharded=false");
    expect(plan(push)).toBe("sharded=false");
    files(["apps/api/src/app.ts"]);
    expect(
      plan({ EVENT: "push", BEFORE: "0000000000000000000000000000000000000000", AFTER: "d" }),
    ).toBe("sharded=false");
  });
});

describe("infra/ci/wait-shards.sh", () => {
  const names = shardNames().map((n) => `tests (${n})`);
  const rows = (r: [string, string, string][]): string =>
    r.map(([n, s, c]) => `${n}\t${s}\t${c}`).join("\\n");
  const wait = () =>
    run("infra/ci/wait-shards.sh", {
      GITHUB_RUN_ID: "1",
      GH_TOKEN: "x",
      WAIT_SECONDS: "2",
      POLL_SECONDS: "1",
    });

  it("succeeds when plan and every shard succeeded", () => {
    gh(
      `printf '${rows([["plan", "completed", "success"], ...names.map((n): [string, string, string] => [n, "completed", "success"])])}\\n'`,
    );
    expect(wait().status).toBe(0);
  });

  it("fails at once when a shard failed or was cancelled, naming it", () => {
    for (const bad of ["failure", "cancelled"]) {
      const r = names.map((n, i): [string, string, string] =>
        i === 1 ? [n, "completed", bad] : [n, "in_progress", ""],
      );
      gh(`printf '${rows([["plan", "completed", "success"], ...r])}\\n'`);
      const out = wait();
      expect(out.status).toBe(1);
      expect(out.stderr).toContain(`${names[1]} ${bad}`);
    }
  });

  it("fails when plan failed, and when a shard never appears or never finishes (timeout)", () => {
    gh(`printf '${rows([["plan", "completed", "failure"]])}\\n'`);
    expect(wait().status).toBe(1);
    gh(
      `printf '${rows([
        ["plan", "completed", "success"],
        [names[0] ?? "", "completed", "success"],
      ])}\\n'`,
    );
    expect(wait().status).toBe(1); // the other shards were never created
    gh(
      `printf '${rows([["plan", "completed", "success"], ...names.map((n): [string, string, string] => [n, "in_progress", ""])])}\\n'`,
    );
    expect(wait().status).toBe(1);
    // plan succeeded and created no shard (plan and check disagreed): fail fast, not at the timeout
    gh(`printf '${rows([["plan", "completed", "success"]])}\\n'`);
    const started = Date.now();
    const none = run("infra/ci/wait-shards.sh", {
      GITHUB_RUN_ID: "1",
      GH_TOKEN: "x",
      WAIT_SECONDS: "60",
      POLL_SECONDS: "1",
    });
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("created no test shard");
    expect(Date.now() - started).toBeLessThan(30_000);
    gh("exit 1"); // the API is unreachable: never green
    expect(wait().status).toBe(1);
  });
});
