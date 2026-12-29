// A push to main of many commits (the pack train had 225): `gh api --paginate .../compare/A...B` gives
// one document per page and only the first has `files`; the later pages have none. The file list of a
// push must be read from page 1 alone, never stop at the pages without `files`, and the fallback run of
// `check` ("Full run: …") must start PostgreSQL, since it is the whole suite (levyrail-ops #5, C15 on the
// red run of main 0efa1012, C4's note). Configuration and shell scripts, run with a fake `gh`; no
// PostgreSQL needed. Two-tenant data: N/A.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string): string => readFileSync(join(REPO, p), "utf8");

/** The `--jq` argument of the call that lists a push's files, as written in the file. */
function pushJq(text: string, where: string): string {
  const found = [...text.matchAll(/compare\/\$BEFORE\.\.\.\$AFTER" --jq '([^']+)'/g)].map(
    (m) => m[1] ?? "",
  );
  expect(found, `one push file list in ${where}`).toHaveLength(1);
  return found[0] ?? "";
}

/** What `gh api --paginate` prints for a compare of three pages: page 1 has `files`, the others none. */
const PAGES = [
  JSON.stringify({
    files: [
      { filename: "apps/api/src/app.ts", status: "modified" },
      { filename: "docs/moved.md", previous_filename: "docs/old.md", status: "renamed" },
    ],
  }),
  JSON.stringify({ commits: [] }),
  JSON.stringify({ files: null }),
].join("\n");

const SOURCES: [string, string][] = [
  ["the scope step of .github/workflows/ci.yml", ".github/workflows/ci.yml"],
  ["infra/ci/shard-plan.sh", "infra/ci/shard-plan.sh"],
];

describe.each(SOURCES)("the push file list of %s", (_name, file) => {
  const expression = pushJq(read(file), file);

  it("reads a compare of several pages: the files of page 1, and no error on the pages without", () => {
    const r = spawnSync("jq", ["-r", expression], { input: PAGES, encoding: "utf8" });
    expect(r.error, "the jq binary is needed to run this test").toBeUndefined();
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l !== "")).toEqual([
      "apps/api/src/app.ts",
      "docs/moved.md",
      "docs/old.md",
    ]);
  });
});

// ---- the two scripts, with a fake `gh` -----------------------------------------------------
let dir = "";
const gh = (body: string): void => {
  const f = join(dir, "bin/gh");
  writeFileSync(f, `#!/bin/sh\n${body}\n`);
  chmodSync(f, 0o755);
};
const env = (extra: Record<string, string>): Record<string, string> => ({
  PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
  GITHUB_REPOSITORY: "o/r",
  ...extra,
});
const push = { EVENT: "push", BEFORE: "abc", AFTER: "def" };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "compare-pages-"));
  mkdirSync(join(dir, "bin"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("infra/ci/shard-plan.sh on a push", () => {
  const plan = () =>
    spawnSync("bash", ["infra/ci/shard-plan.sh"], { cwd: REPO, env: env(push), encoding: "utf8" });

  it("an empty file list is a failure that says so, never a docs-only change", () => {
    gh("true"); // the call succeeds and prints nothing
    const r = plan();
    expect(r.stdout.trim()).toBe("sharded=false");
    expect(r.stderr).toContain("the push's file list is empty");
    expect(r.stderr).not.toContain("docs only");
  });
});

describe("the scope step of .github/workflows/ci.yml on a push", () => {
  const workflow = parse(read(".github/workflows/ci.yml")) as {
    jobs: Record<string, { steps: { id?: string; run?: string }[] }>;
  };
  const script = (workflow.jobs.check?.steps.find((s) => s.id === "scope")?.run ?? "").replaceAll(
    "${{ github.repository }}",
    "o/r",
  );

  /** The step's outputs: each `name=value` line of GITHUB_OUTPUT, and what it printed. */
  const scope = (): { out: Record<string, string>; text: string; status: number | null } => {
    const output = join(dir, "github-output");
    writeFileSync(output, "");
    const r = spawnSync("bash", ["-c", script], {
      cwd: REPO,
      env: env({ ...push, GITHUB_OUTPUT: output, RUNNER_TEMP: dir, CORE: "false", PR: "" }),
      encoding: "utf8",
    });
    const out = Object.fromEntries(
      readFileSync(output, "utf8")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    return { out, text: r.stdout + r.stderr, status: r.status };
  };

  it("the step exists and is the one under test", () => {
    expect(script).toContain("full()");
  });

  it("the fallbacks of full() (list unreadable, 300 files or more) start PostgreSQL: the run is the whole suite", () => {
    gh("exit 1"); // the file list cannot be read
    const unread = scope();
    expect(unread.text).toContain("the push's file list could not be read");
    expect(unread.out).toMatchObject({ mode: "full", python: "true", pg: "true" });
    gh(`seq 1 400 | sed 's/^/f/'`); // 300 files or more
    const long = scope();
    expect(long.text).toContain("300 files or more in one push");
    expect(long.out).toMatchObject({ mode: "full", pg: "true" });
  });

  it("an empty file list is the full run, never a docs-only skip", () => {
    gh("true");
    const empty = scope();
    expect(empty.text).toContain("the push's file list is empty");
    expect(empty.out).toMatchObject({ mode: "full", pg: "true" });
    expect(empty.out.mode).not.toBe("skip");
  });
});
