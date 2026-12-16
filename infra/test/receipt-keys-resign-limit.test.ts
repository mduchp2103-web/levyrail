// No database: a fake psql answers `receipt-keys.sh resign` (ADR-018a §2.7). The manual-review list
// shows at most 100 actions; when the query found more, the script says so instead of cutting the
// list silently (a C4 nit on the review of the resign command). Two-tenant data: N/A, shell only.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../ops/receipt-keys.sh");
const dir = mkdtempSync(join(tmpdir(), "rk-limit-"));
const reviewFile = join(dir, "review.txt");
writeFileSync(
  join(dir, "psql"),
  `#!/usr/bin/env bash
in=$(cat)
case $in in
  *"SELECT DISTINCT k.issuer"*) exit 0 ;;
  *"SELECT c.action_id"*) cat ${JSON.stringify(reviewFile)}; exit 0 ;;
esac
echo 0
`,
);
chmodSync(join(dir, "psql"), 0o755);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const go = (n: number) => {
  writeFileSync(reviewFile, n === 0 ? "" : `${ids(n).join("\n")}\n`);
  const r = spawnSync("bash", [script, "resign", "5"], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      MIGRATION_DATABASE_URL: "postgres://u:pw@localhost/main",
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const listed = (out: string) => out.match(/^ {2}00000000-0000-4000-8000-\d{12}$/gm)?.length ?? 0;

describe("receipt-keys.sh resign: the manual-review list is capped and says so", () => {
  it("asks the database for one row more than it shows", () => {
    const src = readFileSync(script, "utf8");
    expect(src).toContain("ORDER BY 1 LIMIT 101;");
  });

  it("100 or fewer: all are listed and nothing says the list is cut", () => {
    for (const n of [1, 99, 100]) {
      const r = go(n);
      expect(r.code, r.out).toBe(0);
      expect(listed(r.out), String(n)).toBe(n);
      expect(r.out).not.toContain("and more");
    }
  });

  it("101 or more: the first 100 are listed and the script says there are more", () => {
    const r = go(101);
    expect(r.code, r.out).toBe(0);
    expect(listed(r.out)).toBe(100);
    expect(r.out).toContain("resign: and more: only the first 100 by action id are shown");
    expect(r.out).not.toContain(ids(101)[100] ?? "never");
  });

  it("none: no review section at all", () => {
    const r = go(0);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("manual review");
  });
});
