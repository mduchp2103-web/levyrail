// A code file moved INTO docs/ is not a docs-only change (the same gap as C4's F4 on #2124 for a
// PR, closed for the PR lists by #2196; approved for the two push lists by the maintainer via the
// coordinator, levyrail-ops #4 8052224731). GitHub's `compare/BEFORE...AFTER` answers
// `files[].filename` (the new path) and, for a rename, `previous_filename`. A list of new paths
// alone makes `git mv packages/money/src/a.ts docs/a.ts` look like a document, so the scope skips
// the run that the removal of a source file needs.
//
// The test takes the real `--jq` expression of the push list out of the workflow and out of the
// shard script, runs the real `jq` over a payload of the shape GitHub gives, and plans the result.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildGraph, plan } from "../ci/scope.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string): string => readFileSync(resolve(REPO, rel), "utf8");

/** The `--jq` argument of the call that lists a push's files, as written in the file. */
function pushFilesJq(text: string, where: string): string {
  const found = [...text.matchAll(/compare\/\$BEFORE\.\.\.\$AFTER" --jq '([^']+)'/g)].map(
    (m) => m[1] ?? "",
  );
  expect(found, `one push file list in ${where}`).toHaveLength(1);
  return found[0] ?? "";
}

const SOURCES: [string, string][] = [
  ["the scope step of .github/workflows/ci.yml", ".github/workflows/ci.yml"],
  ["infra/ci/shard-plan.sh", "infra/ci/shard-plan.sh"],
];

/** What GitHub answers for `GET /compare/A...B` (one page), reduced to what the list reads. */
const PAYLOAD = {
  files: [
    {
      filename: "docs/moved.ts",
      previous_filename: "packages/money/src/moved.ts",
      status: "renamed",
    },
    { filename: "docs/added.md", status: "added" },
    { filename: "docs/edited.md", status: "modified" },
    { filename: "docs/kept.md", previous_filename: "docs/old.md", status: "renamed" },
  ],
};

function listOf(expression: string, payload: unknown): string[] {
  const r = spawnSync("jq", ["-r", expression], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  expect(r.error, "the jq binary is needed to run this test").toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split("\n").filter((l) => l !== "");
}

describe.each(SOURCES)("the push file list of %s", (_name, file) => {
  const expression = pushFilesJq(read(file), file);

  it("names the old path of a renamed file as well as the new one", () => {
    const files = listOf(expression, PAYLOAD);
    expect(files).toContain("docs/moved.ts");
    expect(files).toContain("packages/money/src/moved.ts");
    expect(files).toContain("docs/old.md"); // also a move inside docs/
  });

  it("lists a file that was not renamed once, without an empty or null line", () => {
    const files = listOf(expression, PAYLOAD);
    expect(files.filter((f) => f === "docs/added.md")).toHaveLength(1);
    expect(files.filter((f) => f === "docs/edited.md")).toHaveLength(1);
    expect(files).not.toContain("null");
  });

  it("a push that only moves a code file into docs/ is not a docs-only change", () => {
    const graph = buildGraph(REPO);
    const moved = plan(listOf(expression, PAYLOAD), graph);
    expect(moved.mode).not.toBe("skip");
    expect(moved.reason).toContain("packages/money");
    // the same change as the new paths alone would read: the docs-only plan this test must not give
    const alone = plan(["docs/moved.ts"], graph);
    expect(alone.mode).toBe("skip");
  });

  it("an empty page and a page with no rename stay as they were", () => {
    expect(listOf(expression, { files: [] })).toEqual([]);
    expect(listOf(expression, { files: [{ filename: "a.ts", status: "added" }] })).toEqual([
      "a.ts",
    ]);
    // an explicit null is no line either
    const nulled = { files: [{ filename: "a.ts", previous_filename: null, status: "added" }] };
    expect(listOf(expression, nulled)).toEqual(["a.ts"]);
  });
});
