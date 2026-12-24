import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildGraph, closure, plan } from "../ci/scope.js";

/**
 * A change that touches only apps/web checks apps/web and the packages that read it directly, and
 * stops there: not what depends on those (coordinator, levyrail-ops #4 8032156189 point 3).
 * Every push to main still runs everything (ci.yml); this file only pins the plan of a pull request.
 *
 * The fixture copies the real shape: infra and tests/adversarial read apps/web by path, apps/api
 * and tests/contract read infra, tests/critical reads tests/adversarial, everything reads the db.
 */
let root = "";
// No quoted "../x" literal may appear in this file: the scope reads every quoted relative path of
// infra's own sources, so a literal here would become a real edge of the real graph (review F1).
const up = (n: number, p: string): string => `${"../".repeat(n)}${p}`;
function put(rel: string, text: string): void {
  const f = join(root, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
}
function pkg(dir: string, name: string, deps: string[] = []): void {
  put(
    `${dir}/package.json`,
    JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])) }),
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scope-web-"));
  pkg("packages/db", "@levyrail/db");
  pkg("packages/other", "@levyrail/other", ["@levyrail/db"]);
  pkg("apps/api", "@levyrail/api", ["@levyrail/db"]);
  pkg("apps/web", "@levyrail/web");
  pkg("infra", "@levyrail/infra");
  pkg("tests/adversarial", "@levyrail/adversarial");
  pkg("tests/contract", "@levyrail/contract");
  pkg("tests/critical", "@levyrail/critical");
  put("apps/web/src/a.ts", "export {};\n");
  put("apps/web/index.html", "<p>x</p>\n");
  put("infra/test/page.test.ts", `const p = "${up(2, "apps/web/index.html")}";\n`);
  put("tests/adversarial/web.test.ts", `import "${up(2, "apps/web/src/a.js")}";\n`);
  put("apps/api/src/spec.ts", `import "${up(3, "infra/test/page.test.js")}";\n`);
  put("tests/contract/c.test.ts", `import "${up(2, "infra/test/page.test.js")}";\n`);
  put("tests/critical/x.test.ts", `import "${up(2, "tests/adversarial/web.test.js")}";\n`);
  put("packages/db/src/index.ts", "export const x = 1;\n");
  put("packages/other/src/o.ts", "export const o = 1;\n");
  put("docs/note.md", "# note\n");
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a pull request that touches only apps/web", () => {
  it("checks apps/web and the packages that read it directly, and nothing that depends on those", () => {
    const g = buildGraph(root);
    // the fixture is what the rule is about: the closure of apps/web reaches the api and the contracts
    expect([...closure(g, new Set(["apps/web"]))].sort()).toEqual([
      "apps/api",
      "apps/web",
      "infra",
      "tests/adversarial",
      "tests/contract",
      "tests/critical",
    ]);
    const p = plan(["apps/web/src/a.ts", "apps/web/index.html"], g);
    expect(p.mode).toBe("filtered");
    expect(p.checkDirs).toEqual(["apps/web", "infra", "tests/adversarial"]);
    expect(p.testDirs).toEqual(["apps/web", "infra", "tests/adversarial"]);
    expect(p.reason).toContain("apps/web");
  });

  it("a document next to it does not widen it", () => {
    const p = plan(["apps/web/src/a.ts", "docs/note.md"], buildGraph(root));
    expect(p.checkDirs).toEqual(["apps/web", "infra", "tests/adversarial"]);
  });

  it("any other package changed with it gives the ordinary closure", () => {
    const g = buildGraph(root);
    const p = plan(["apps/web/src/a.ts", "packages/other/src/o.ts"], g);
    expect(p.checkDirs).toEqual([...closure(g, new Set(["apps/web", "packages/other"]))].sort());
    expect(p.checkDirs).toContain("tests/critical");
  });

  it("a package that reads it changed with it gives the ordinary closure", () => {
    const g = buildGraph(root);
    const p = plan(["apps/web/src/a.ts", "infra/test/page.test.ts"], g);
    expect(p.checkDirs).toEqual([...closure(g, new Set(["apps/web", "infra"]))].sort());
    expect(p.checkDirs).toContain("apps/api");
  });

  it("only a change of apps/web gets this: the same change in another package keeps its closure", () => {
    const g = buildGraph(root);
    expect(plan(["infra/test/page.test.ts"], g).checkDirs).toEqual(
      [...closure(g, new Set(["infra"]))].sort(),
    );
    expect(plan(["packages/db/src/index.ts"], g).checkDirs).toContain("tests/critical");
  });

  it("the scope itself, the lockfile and any file in no package still run everything", () => {
    const g = buildGraph(root);
    for (const f of ["infra/ci/scope.ts", "pnpm-lock.yaml", "scripts/x.sh"]) {
      const p = plan([f, "apps/web/src/a.ts"], g);
      expect(p.mode, f).toBe("full");
      expect(p.checkDirs, f).toEqual(g.dirs);
    }
  });
});

describe("the real repository", () => {
  it("this test file adds no edge to the real graph: a change of tests/adversarial stays small (review F1)", () => {
    const g = buildGraph(join(import.meta.dirname, "../.."));
    expect(g.deps.get("infra")?.has("tests/adversarial")).toBe(false);
    expect(plan(["tests/adversarial/x.test.ts"], g).checkDirs).not.toContain("apps/api");
  });

  it("a web-only change does not reach the api, the database, the worker or the safety suites", () => {
    const real = join(import.meta.dirname, "../..");
    const g = buildGraph(real);
    const direct = [...g.deps].filter(([, s]) => s.has("apps/web")).map(([d]) => d);
    const p = plan(["apps/web/src/anything.ts"], g);
    expect(p.mode).toBe("filtered");
    expect(p.checkDirs).toEqual(["apps/web", ...direct].sort());
    // the rule relies on these two readers being seen by the graph (review F3)
    expect(p.checkDirs).toEqual(expect.arrayContaining(["infra", "tests/adversarial"]));
    for (const d of ["apps/api", "apps/worker", "packages/db", "tests/critical"]) {
      expect(p.checkDirs, d).not.toContain(d);
    }
  });
});
