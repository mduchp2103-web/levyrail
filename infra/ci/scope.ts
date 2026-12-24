/**
 * What a CI run must check (founder, issue #278 of 30/11 10:00 and 10:10): the packages a change
 * touches and everything that depends on them, instead of the whole repository (a change that
 * touches only a SHALLOW package: that package and its direct readers).
 *
 * "Depends on" is the declared dependency (package.json) plus every relative path a source file
 * of a package points into another package (`../../packages/db/test/pg.js`): several suites
 * (tests/critical, tests/adversarial, tests/contract) import by path, which `pnpm --filter
 * "...[ref]"` does not see. A relative path that leads out of the package to a file that is in no
 * package (a document, the OpenAPI file) makes that file an extra input of the package.
 *
 * Fail-open: a file in no known place (the lockfile, root config, `.github/`, this folder) or an
 * unreadable input gives mode "full". The workflow also runs the full suite on every push to main.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";

export type Mode = "skip" | "full" | "filtered";

export interface Plan {
  mode: Mode;
  reason: string;
  /** Package directories to lint, type-check and test (closed under "depends on"; direct readers only for a SHALLOW package). */
  checkDirs: string[];
  /** The same without the archived tax packages, whose own suites no longer run in CI. */
  testDirs: string[];
  /** Any of testDirs needs PostgreSQL. */
  needsPg: boolean;
}

/** Folders whose tests never need PostgreSQL (kept from ci.yml; see the comment there). */
export const DB_FREE = new Set([
  "apps/web",
  "packages/model-gateway",
  "packages/scenarios",
  "tests/contract",
]);

/** Archived in LEV-005 (ADR-001 §11-§12): still linted and type-checked, tests no longer run. */
export const ARCHIVED_TESTS = new Set([
  "packages/core",
  "packages/knowledge",
  "packages/quote-service",
  "packages/taxid",
  "packages/fx",
  "packages/x402-middleware",
]);

/** A change here always runs the two safety suites (CLAUDE.md, founder 10:10). */
const CORE =
  /^(packages\/db\/|packages\/actions-core\/|apps\/api\/|apps\/worker\/|apps\/migrate\/)/;
const SAFETY = ["tests/critical", "tests/adversarial"];

/**
 * Packages that nothing is built on: a change that touches only one of these checks it and the
 * packages that read it directly, and stops there. Nearly everything depends on infra, which reads
 * apps/web by path, so the full closure of a web-only pull request was the whole repository
 * (coordinator, levyrail-ops #4 8032156189 point 3). Every push to main still runs everything.
 *
 * Accepted gap (review of this change): a test that scans a whole folder by a path built from
 * segments is not an edge of the graph, so it is skipped when it is not a direct reader. Known case:
 * apps/api/test/woocommerce-store-checks.test.ts scans every file under apps/ for one identifier.
 * Main's run catches it.
 */
export const SHALLOW = new Set(["apps/web"]);

const DOCS = /^(docs\/|briefs\/)|\.md$/;
const PACKAGE_FILE = /^(apps|packages|tests)\/[^/]+\/|^infra\//;
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs|json)$/;
const REL = /["'`](\.{1,2}\/[^"'`\n]*)["'`]/g;

export interface Graph {
  dirs: string[];
  /** dir -> dirs it depends on */
  deps: Map<string, Set<string>>;
  /** dir -> repo paths (files or folders outside every package) it reads */
  inputs: Map<string, Set<string>>;
}

function packageDirs(root: string): string[] {
  const out: string[] = [];
  for (const parent of ["packages", "apps"]) {
    const base = join(root, parent);
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base)) {
      if (existsSync(join(base, d, "package.json"))) out.push(`${parent}/${d}`);
    }
  }
  if (existsSync(join(root, "infra/package.json"))) out.push("infra");
  for (const d of ["adversarial", "contract", "critical", "e2e"]) {
    if (existsSync(join(root, "tests", d, "package.json"))) out.push(`tests/${d}`);
  }
  return out.sort();
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "coverage" || name.startsWith("."))
      continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (SOURCE.test(name)) out.push(p);
  }
}

/** The package a repo-relative path belongs to ("" when none). */
export function owner(dirs: readonly string[], path: string): string {
  return dirs.find((d) => path === d || path.startsWith(`${d}/`)) ?? "";
}

export function buildGraph(root: string): Graph {
  const dirs = packageDirs(root);
  const names = new Map<string, string>();
  for (const d of dirs) {
    const pkg = JSON.parse(readFileSync(join(root, d, "package.json"), "utf8")) as {
      name?: string;
    };
    if (pkg.name !== undefined) names.set(pkg.name, d);
  }
  const deps = new Map<string, Set<string>>();
  const inputs = new Map<string, Set<string>>();
  for (const d of dirs) {
    const dep = new Set<string>();
    const extra = new Set<string>();
    const pkg = JSON.parse(readFileSync(join(root, d, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      for (const n of Object.keys(pkg[field] ?? {})) {
        const target = names.get(n);
        if (target !== undefined && target !== d) dep.add(target);
      }
    }
    const files: string[] = [];
    walk(join(root, d), files);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(REL)) {
        const spec = m[1];
        if (spec === undefined) continue;
        const target = relative(root, normalize(join(dirname(f), spec)))
          .split(sep)
          .join("/");
        if (target.startsWith("..") || target === "") continue;
        const o = owner(dirs, target);
        if (o === d) continue;
        if (o !== "") dep.add(o);
        else if (existsSync(join(root, target))) extra.add(target);
      }
    }
    deps.set(d, dep);
    inputs.set(d, extra);
  }
  return { dirs, deps, inputs };
}

/** `start` and the packages that depend on it directly (no further). */
export function directDependents(graph: Graph, start: ReadonlySet<string>): Set<string> {
  const out = new Set(start);
  for (const [d, dep] of graph.deps) {
    for (const x of dep) {
      if (start.has(x)) out.add(d);
    }
  }
  return out;
}

/** Everything that depends on `start`, directly or through others, and `start` itself. */
export function closure(graph: Graph, start: ReadonlySet<string>): Set<string> {
  const seen = new Set(start);
  for (let grew = true; grew;) {
    grew = false;
    for (const [d, dep] of graph.deps) {
      if (seen.has(d)) continue;
      for (const x of dep) {
        if (seen.has(x)) {
          seen.add(d);
          grew = true;
          break;
        }
      }
    }
  }
  return seen;
}

function full(graph: Graph, reason: string): Plan {
  const testDirs = graph.dirs.filter((d) => !ARCHIVED_TESTS.has(d));
  return { mode: "full", reason, checkDirs: graph.dirs, testDirs, needsPg: true };
}

export function plan(files: readonly string[], graph: Graph): Plan {
  const named = files.filter((f) => f !== "");
  const code = named.filter((f) => !DOCS.test(f) && !f.startsWith("sdks/python/"));
  const python = named.some((f) => f.startsWith("sdks/python/"));
  // Documents and shared files that a package reads count as a change of that package, also when
  // nothing else changed (review of #444, F1).
  const read = new Set<string>();
  for (const f of named) {
    for (const [d, extra] of graph.inputs) {
      for (const x of extra) if (f === x || f.startsWith(`${x}/`)) read.add(d);
    }
  }
  if (code.length === 0 && !python && read.size === 0)
    return { mode: "skip", reason: "docs only", checkDirs: [], testDirs: [], needsPg: false };
  for (const f of code) {
    if (f.startsWith("infra/ci/")) return full(graph, `the CI scope itself changed: ${f}`);
    if (!PACKAGE_FILE.test(f)) return full(graph, `a file outside every package: ${f}`);
    if (owner(graph.dirs, f) === "") return full(graph, `a file in no known package: ${f}`);
  }
  const touched = new Set<string>(read);
  for (const f of code) touched.add(owner(graph.dirs, f));
  if (code.some((f) => CORE.test(f)))
    for (const s of SAFETY) if (graph.dirs.includes(s)) touched.add(s);
  const shallow = touched.size === 1 && [...touched].every((d) => SHALLOW.has(d));
  const affected = shallow ? directDependents(graph, touched) : closure(graph, touched);
  const checkDirs = graph.dirs.filter((d) => affected.has(d));
  const testDirs = checkDirs.filter((d) => !ARCHIVED_TESTS.has(d));
  return {
    mode: "filtered",
    reason: `packages: ${[...touched].sort().join(" ") || "none"}${shallow ? " (direct readers only)" : ""}`,
    checkDirs,
    testDirs,
    needsPg: testDirs.some((d) => !DB_FREE.has(d)),
  };
}

/** `node --import tsx infra/ci/scope.ts <file with one changed path per line>` -> key=value lines. */
export function run(root: string, listFile: string): string {
  const files = readFileSync(listFile, "utf8")
    .split("\n")
    .map((l) => l.trim());
  let p: Plan;
  try {
    p = plan(files, buildGraph(root));
  } catch (e) {
    p = {
      mode: "full",
      reason: `the scope could not be computed (${e instanceof Error ? e.name : "error"})`,
      checkDirs: [],
      testDirs: [],
      needsPg: true,
    };
  }
  return [
    `mode=${p.mode}`,
    `reason=${p.reason}`,
    `check_dirs=${p.checkDirs.join(" ")}`,
    `test_dirs=${p.testDirs.join(" ")}`,
    `needs_pg=${String(p.needsPg)}`,
  ].join("\n");
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("scope.ts") && process.argv[2]) {
  process.stdout.write(`${run(process.cwd(), process.argv[2])}\n`);
}
