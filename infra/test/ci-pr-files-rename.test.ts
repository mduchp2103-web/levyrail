// A file moved INTO apps/web from another package is not a web-only change (C4's F4 on #2124,
// approved for the one `--jq` line of the PR file list by the maintainer via the coordinator,
// levyrail-ops #4 8045285341). GitHub's `pulls/N/files` gives `filename` (the new path) and, for a
// rename, `previous_filename`; a list of new paths alone makes `git mv packages/x/a apps/web/a`
// look like a change of apps/web only, so the SHALLOW plan skips what reads packages/x.
//
// The test takes the real `--jq` expression out of the workflow and out of the shard script,
// runs the real `jq` over a payload of the shape GitHub gives, and plans the result.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildGraph, plan } from "../ci/scope.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string): string => readFileSync(resolve(REPO, rel), "utf8");

/** The `--jq` argument of the call that lists a PR's files, as written in the file. */
function prFilesJq(text: string, where: string): string {
  const found = [...text.matchAll(/pulls\/\$PR\/files" --jq '([^']+)'/g)].map((m) => m[1] ?? "");
  expect(found, `one PR file list in ${where}`).toHaveLength(1);
  return found[0] ?? "";
}

const SOURCES: [string, string][] = [
  ["the scope step of .github/workflows/ci.yml", ".github/workflows/ci.yml"],
  ["infra/ci/shard-plan.sh", "infra/ci/shard-plan.sh"],
];

/** What GitHub answers for `GET /pulls/N/files` (one page), reduced to what the list reads. */
const PAYLOAD = [
  {
    filename: "apps/web/src/moved.ts",
    previous_filename: "packages/money/src/moved.ts",
    status: "renamed",
  },
  { filename: "apps/web/src/added.ts", status: "added" },
  { filename: "apps/web/src/edited.ts", status: "modified" },
  { filename: "apps/web/src/kept.ts", previous_filename: "apps/web/src/old.ts", status: "renamed" },
];

function listOf(expression: string, payload: unknown): string[] {
  const r = spawnSync("jq", ["-r", expression], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  expect(r.error, "the jq binary is needed to run this test").toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split("\n").filter((l) => l !== "");
}

describe.each(SOURCES)("the PR file list of %s", (_name, file) => {
  const expression = prFilesJq(read(file), file);

  it("names the old path of a renamed file as well as the new one", () => {
    const files = listOf(expression, PAYLOAD);
    expect(files).toContain("apps/web/src/moved.ts");
    expect(files).toContain("packages/money/src/moved.ts");
    expect(files).toContain("apps/web/src/old.ts"); // also a move inside the package
  });

  it("lists a file that was not renamed once, without an empty or null line", () => {
    const files = listOf(expression, PAYLOAD);
    expect(files.filter((f) => f === "apps/web/src/added.ts")).toHaveLength(1);
    expect(files.filter((f) => f === "apps/web/src/edited.ts")).toHaveLength(1);
    expect(files).not.toContain("null");
  });

  it("a rename from packages/money into apps/web is not a web-only change", () => {
    const graph = buildGraph(REPO);
    const moved = plan(listOf(expression, PAYLOAD), graph);
    expect(moved.reason).toContain("packages/money");
    expect(moved.reason).not.toContain("(direct readers only)");
    // the same change as the new paths alone would read: the web-only plan this test must not give
    const alone = plan(["apps/web/src/moved.ts"], graph);
    expect(alone.reason).toContain("(direct readers only)");
    expect(moved.checkDirs.length).toBeGreaterThan(alone.checkDirs.length);
  });

  it("an empty page and a page with no rename stay as they were", () => {
    expect(listOf(expression, [])).toEqual([]);
    expect(listOf(expression, [{ filename: "a.ts", status: "added" }])).toEqual(["a.ts"]);
  });
});
