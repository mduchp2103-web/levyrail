// The CI workflow itself (issue #278 of 1/12: two defects of the "filtered" mode of ci.yml that
// only showed on GitHub). No PostgreSQL needed: the file is read and checked as data.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string | number | boolean>;
  env?: Record<string, string>;
  run?: string;
}
const workflow = parse(readFileSync(resolve(REPO, ".github/workflows/ci.yml"), "utf8")) as {
  jobs: { check: { steps: Step[] } };
};
const steps = workflow.jobs.check.steps;

describe(".github/workflows/ci.yml", () => {
  it("every step that runs the tests sets DATABASE_URL, in full and in filtered mode (C6 on #463)", () => {
    // test files of the real-PostgreSQL group throw when CI is set and DATABASE_URL is not
    const running = steps.filter((s) => /pnpm -r[^\n]*\btest\b/.test(s.run ?? ""));
    expect(running.length).toBeGreaterThanOrEqual(2); // the full step and the filtered step
    for (const s of running)
      expect(s.env?.DATABASE_URL, s.if ?? s.run).toMatch(
        /^postgres:\/\/postgres:postgres@localhost:5432\//,
      );
  });

  // #278 of 1/12 (founder): a docs-only run installs nothing, so a cache saved by a step that
  // was set up BEFORE the scope decision finds no store and fails the job at its post step
  // ("Path Validation Error", runs 46663970615 on main and 46678692020 on a PR).
  it("the pnpm store is cached only after the scope decision and only when packages run (docs-only runs stay green)", () => {
    const scope = steps.findIndex((s) => s.id === "scope");
    const install = steps.findIndex((s) => /pnpm install/.test(s.run ?? ""));
    expect(scope).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(scope);
    // setup-node's own `cache: pnpm` saves in its post step whatever the scope decided
    const setupNode = steps.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(setupNode).toBeDefined();
    expect(setupNode?.with?.cache).toBeUndefined();
    // every cache of the pnpm store is a step of its own: after the scope, before the install,
    // and skipped in mode=skip (a skipped step has no post step)
    const caches = steps
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.uses?.startsWith("actions/cache@") && /pnpm/.test(String(s.with?.key)));
    expect(caches.length).toBe(1);
    for (const { s, i } of caches) {
      expect(i).toBeGreaterThan(scope);
      expect(i).toBeLessThan(install);
      // exactly this condition: `|| always()` would run the cache (and its post step) in skip mode
      expect(s.if?.trim()).toBe("steps.scope.outputs.mode != 'skip'");
      // the path is the one pnpm reports, read by a step of its own that is skipped the same way
      expect(String(s.with?.path)).toBe("${{ steps.pnpmstore.outputs.path }}");
      const store = steps.findIndex((x) => x.id === "pnpmstore");
      expect(store).toBeGreaterThan(scope);
      expect(store).toBeLessThan(i);
      expect(steps[store]?.if?.trim()).toBe("steps.scope.outputs.mode != 'skip'");
    }
    // nothing before the scope step caches anything
    for (const s of steps.slice(0, scope + 1)) {
      expect(s.uses ?? "").not.toMatch(/^actions\/cache@/);
      expect(s.with?.cache).toBeUndefined();
    }
  });

  // 3/12 (#710): actions/setup-node@v5 caches the package manager on its own (it reads
  // `packageManager` in package.json) unless told not to, so leaving out `cache:` is not enough.
  it("setup-node does not cache the package manager by itself (a docs-only run has no store to save)", () => {
    const setupNode = steps.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(setupNode).toBeDefined();
    expect(setupNode?.with?.["package-manager-cache"]).toBe(false);
  });

  it("ESLint of the filtered mode runs one process per directory, heap from the shell, not from pnpm (C1 on #469, C3 on #1178)", () => {
    // `pnpm exec` sets NODE_OPTIONS from `.npmrc` (node-options) over the step's env, so the heap
    // size of the step must be written on the command line, on the binary itself
    const lint = steps.find(
      (s) => /infra\/ci\/lint\.sh/.test(s.run ?? "") && /DIRS/.test(s.run ?? ""),
    );
    expect(lint?.run).toBeDefined();
    expect(lint?.run).not.toMatch(/pnpm exec eslint|bin\/eslint \$DIRS/);
    const m = /NODE_OPTIONS=--max-old-space-size=(\d+)\s+bash infra\/ci\/lint\.sh \$DIRS/.exec(
      lint?.run ?? "",
    );
    expect(m).not.toBeNull();
    // at least what the root `pnpm lint` script gives the full run
    const root = JSON.parse(readFileSync(resolve(REPO, "package.json"), "utf8")) as {
      scripts: { lint: string };
    };
    const full = Number(/max-old-space-size=(\d+)/.exec(root.scripts.lint)?.[1]);
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(full);
  });
});
