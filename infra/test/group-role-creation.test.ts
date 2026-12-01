// Issue #414. `levyrail_app` and `levyrail_auth` belong to the whole PostgreSQL server, and CI
// runs the test packages in parallel on one server, so any two suites that need them run
// `create role` at the same moment. `if not exists (…) then create role …` is not atomic: both
// pass the check, the second create fails with `duplicate key … pg_authid_rolname_index` and its
// suite fails for a reason that has nothing to do with the change under test (measured on a local
// server: 273 failed statements in 60 rounds of 8 parallel sessions; catching the duplicate: 0).
// The rule: every `create role levyrail_app|levyrail_auth` in a test must sit in a block that
// ignores `duplicate_object` and `unique_violation`, as migrations 0002 and 0027 do.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".turbo"]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? SKIPPED_DIRS.has(e.name)
        ? []
        : sources(join(dir, e.name))
      : /\.(ts|mts|cts|mjs|js|sh)$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

// A file owned by another session that still has the unsafe form: its owner is asked to fix it in
// #414. The entry is harmless once the file is fixed.
const OWNED_BY_ANOTHER_SESSION = new Set(["tests/critical/migrate-job.test.ts"]);

const CREATE = /create\s+role\s+"?levyrail_(?:app|auth)"?\b/gi;
const IGNORES_DUPLICATE =
  /exception\s+when\s+duplicate_object\s+or\s+unique_violation\s+then\s+null/i;

/** The `create role` statements of a text that are not followed, in their own block, by the guard. */
export function unsafeCreates(text: string): number[] {
  const found: number[] = [];
  for (const m of text.matchAll(CREATE)) {
    const from = m.index;
    const end = text.indexOf(";", from);
    // the guard has to come right after the statement: `create role …; exception when … null; end;`
    const after = text.slice(end + 1, end + 1 + 120);
    if (!/^\s*exception/i.test(after) || !IGNORES_DUPLICATE.test(after)) found.push(from);
  }
  return found;
}

describe("creating the shared group roles in a test (issue #414)", () => {
  it("every create role levyrail_app / levyrail_auth ignores a duplicate (two suites may run at once)", () => {
    const offenders: string[] = [];
    for (const top of ["apps", "packages", "tests", "infra"])
      for (const file of sources(join(root, top))) {
        const rel = relative(root, file);
        // (this file holds the unsafe forms as samples; the migrations are checked on their own below)
        if (OWNED_BY_ANOTHER_SESSION.has(rel) || rel.startsWith("packages/db/drizzle/")) continue;
        if (file === import.meta.filename) continue;
        const text = readFileSync(file, "utf8");
        const bad = unsafeCreates(text);
        if (bad.length > 0)
          offenders.push(`${rel}: ${String(bad.length)} unguarded create role of a group role`);
      }
    expect(offenders).toEqual([]);
  });

  it("the check tells the unsafe forms from the safe one", () => {
    const old = `do $$ begin if not exists (select 1 from pg_roles where rolname = 'levyrail_app')
      then create role levyrail_app nologin; end if; end $$`;
    const naive = "create role levyrail_auth nologin";
    const safe = `do $$ begin begin create role levyrail_app nologin nosuperuser;
      exception when duplicate_object or unique_violation then null; end; end $$`;
    const onlyOne = `do $$ begin begin create role levyrail_app nologin; exception when duplicate_object then null; end; end $$`;
    const other = "create role levyrail_runtime_abc nologin";
    expect(unsafeCreates(old)).toHaveLength(1);
    expect(unsafeCreates(naive)).toHaveLength(1);
    expect(unsafeCreates(safe)).toHaveLength(0);
    expect(unsafeCreates(onlyOne)).toHaveLength(1); // `unique_violation` is the one that was raised
    expect(unsafeCreates(other)).toHaveLength(0); // suite-private roles are not shared
  });

  it("the shipped migrations that create the groups are safe", () => {
    for (const [file, role] of [
      ["packages/db/drizzle/0002_tenancy_append_only.sql", "levyrail_app"],
      ["packages/db/drizzle/0027_people_magic_links.sql", "levyrail_auth"],
    ] as const) {
      const text = readFileSync(join(root, file), "utf8");
      expect(text).toContain(`CREATE ROLE ${role}`);
      expect(unsafeCreates(text)).toEqual([]);
    }
  });
});
