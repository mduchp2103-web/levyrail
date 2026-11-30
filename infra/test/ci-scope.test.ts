import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildGraph, closure, plan, run } from "../ci/scope.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A small repo: the same shapes as the real one (declared dependency, import by path, a read). */
let root: string;
function put(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function pkg(dir: string, name: string, deps: string[] = []): void {
  put(
    `${dir}/package.json`,
    JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])) }),
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scope-"));
  pkg("packages/db", "@levyrail/db");
  pkg("packages/contracts", "@levyrail/contracts");
  pkg("packages/leaf", "@levyrail/leaf");
  pkg("packages/model-gateway", "@levyrail/model-gateway");
  pkg("packages/taxid", "@levyrail/taxid", ["@levyrail/db"]);
  pkg("apps/api", "@levyrail/api", ["@levyrail/db", "@levyrail/contracts"]);
  pkg("apps/worker", "@levyrail/worker");
  pkg("apps/web", "@levyrail/web");
  pkg("apps/migrate", "@levyrail/migrate", ["@levyrail/db"]);
  pkg("packages/actions-core", "@levyrail/actions-core");
  pkg("tests/critical", "@levyrail/critical", ["@levyrail/db"]);
  pkg("tests/adversarial", "@levyrail/adversarial");
  pkg("infra", "@levyrail/infra");
  put("packages/db/src/index.ts", "export const x = 1;\n");
  put("apps/worker/src/index.ts", 'import { x } from "../../../packages/leaf/src/a.js";\n');
  put("packages/leaf/src/a.ts", "export const a = 1;\n");
  // an import by path that no package.json declares (the real tests/critical does this)
  put(
    "tests/critical/w.test.ts",
    'import { runDispatch } from "../../apps/worker/src/index.js";\n',
  );
  // a read of a document that is in no package
  put("infra/test/spec.test.ts", 'const p = "../../docs/lev-005/deploy-spec.md";\n');
  put("docs/lev-005/deploy-spec.md", "# spec\n");
  put("node_modules/ignored/x.ts", 'import "../../../apps/web/src/a.js";\n');
  put("apps/web/src/a.ts", "export {};\n");
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the graph", () => {
  it("has declared dependencies and imports by path, and reads of files outside every package", () => {
    const g = buildGraph(root);
    expect(g.deps.get("apps/api")).toEqual(new Set(["packages/db", "packages/contracts"]));
    expect(g.deps.get("apps/worker")).toEqual(new Set(["packages/leaf"]));
    expect(g.deps.get("tests/critical")).toEqual(new Set(["packages/db", "apps/worker"]));
    expect(g.inputs.get("infra")).toEqual(new Set(["docs/lev-005/deploy-spec.md"]));
    expect(g.deps.get("apps/web")).toEqual(new Set());
  });

  it("closes over dependents, including through an import by path", () => {
    const g = buildGraph(root);
    expect([...closure(g, new Set(["packages/leaf"]))].sort()).toEqual([
      "apps/worker",
      "packages/leaf",
      "tests/critical",
    ]);
  });
});

describe("the plan", () => {
  const g = () => buildGraph(root);

  it("a docs-only change runs nothing", () => {
    const p = plan(["docs/a.md", "README.md", "briefs/x.txt"], g());
    expect(p.mode).toBe("skip");
    expect(p.testDirs).toEqual([]);
  });

  it("a change in a leaf package runs that package and what depends on it, not the others", () => {
    const p = plan(["packages/leaf/src/a.ts"], g());
    expect(p.mode).toBe("filtered");
    expect(p.checkDirs).toEqual(["apps/worker", "packages/leaf", "tests/critical"]);
  });

  it("a change in a core area also runs tests/critical and tests/adversarial", () => {
    for (const f of [
      "packages/db/drizzle/0001.sql",
      "packages/db/src/index.ts",
      "apps/api/src/x.ts",
      "apps/worker/src/index.ts",
      "apps/migrate/src/main.ts",
      "packages/actions-core/src/x.ts",
    ]) {
      const p = plan([f], g());
      expect(p.mode, f).toBe("filtered");
      expect(p.checkDirs, f).toEqual(
        expect.arrayContaining(["tests/critical", "tests/adversarial"]),
      );
      expect(p.needsPg, f).toBe(true);
    }
  });

  it("a change outside the core areas does not add them", () => {
    const p = plan(["apps/web/src/a.ts"], g());
    expect(p.checkDirs).toEqual(["apps/web"]);
    expect(p.needsPg).toBe(false);
  });

  it("a database-free change needs no PostgreSQL, a database-using one does", () => {
    expect(plan(["packages/model-gateway/src/a.ts"], g()).needsPg).toBe(false);
    expect(plan(["packages/leaf/src/a.ts"], g()).needsPg).toBe(true);
  });

  it("the archived packages are checked but their tests do not run", () => {
    const p = plan(["packages/taxid/src/a.ts"], g());
    expect(p.checkDirs).toEqual(["packages/taxid"]);
    expect(p.testDirs).toEqual([]);
    expect(p.needsPg).toBe(false);
  });

  it("a document that a package reads counts as a change of that package", () => {
    const p = plan(["docs/lev-005/deploy-spec.md", "apps/web/src/a.ts"], g());
    expect(p.checkDirs).toEqual(["apps/web", "infra"]);
  });

  it("a change that only touches a document a package reads still checks that package (review F1)", () => {
    const p = plan(["docs/lev-005/deploy-spec.md"], g());
    expect(p.mode).toBe("filtered");
    expect(p.checkDirs).toEqual(["infra"]);
    // a document nobody reads stays a docs-only change
    expect(plan(["docs/other.md"], g()).mode).toBe("skip");
  });

  it("files outside every package, and the scope itself, run everything", () => {
    for (const f of [
      "pnpm-lock.yaml",
      "package.json",
      "eslint.config.js",
      ".github/workflows/ci.yml",
      "infra/ci/scope.ts",
      "scripts/x.sh",
      "packages/unknown/src/a.ts",
    ]) {
      const p = plan([f, "apps/web/src/a.ts"], g());
      expect(p.mode, f).toBe("full");
      expect(p.checkDirs, f).toEqual(g().dirs);
    }
  });

  it("a change of sdks/python alone needs no pnpm package", () => {
    const p = plan(["sdks/python/x.py"], g());
    expect(p.mode).toBe("filtered");
    expect(p.checkDirs).toEqual([]);
  });

  it("a list that cannot be turned into a scope runs everything", () => {
    const f = join(root, "list.txt");
    writeFileSync(f, "apps/web/src/a.ts\n");
    expect(run(join(root, "missing"), f)).toMatch(/^mode=full/);
    expect(run(root, f)).toMatch(/^mode=filtered\n/);
  });
});

describe("the real repository", () => {
  it("sees the imports by path that pnpm's own graph misses", () => {
    const g = buildGraph(REPO);
    // tests/critical and tests/adversarial import the worker, the API and test helpers by path.
    expect([...(g.deps.get("tests/critical") ?? [])]).toContain("apps/worker");
    expect([...(g.deps.get("tests/adversarial") ?? [])]).toEqual(
      expect.arrayContaining(["apps/api", "apps/worker", "packages/db", "packages/quote-service"]),
    );
    expect([...(g.deps.get("tests/contract") ?? [])]).toContain("apps/api");
  });

  it("a change to packages/db or to the API reaches the critical and adversarial suites", () => {
    const g = buildGraph(REPO);
    for (const f of [
      "packages/db/src/schema.ts",
      "apps/api/src/app.ts",
      "apps/worker/src/index.ts",
    ]) {
      const p = plan([f], g);
      expect(p.testDirs, f).toEqual(
        expect.arrayContaining(["tests/critical", "tests/adversarial"]),
      );
    }
  });
});
