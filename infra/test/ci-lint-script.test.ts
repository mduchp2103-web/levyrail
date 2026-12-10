// infra/ci/lint.sh (C3 on #1178, #278 7575574912): with directories as arguments it runs ONE ESLint
// process per directory (one process for all of them ran out of memory at 8 GB when a change in
// packages/contracts reached 23 directories). A fake ESLint records each call, so no real lint runs.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(args: string[], failOn?: string) {
  const dir = mkdtempSync(join(tmpdir(), "lint-sh-"));
  made.push(dir);
  const log = join(dir, "calls.log");
  const fake = join(dir, "eslint");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash\necho "$*" >> "${log}"\n[ -n "\${FAIL_ON:-}" ] && [[ "$*" == *"$FAIL_ON"* ]] && exit 1\nexit 0\n`,
  );
  chmodSync(fake, 0o755);
  const r = spawnSync("bash", [join(REPO, "infra/ci/lint.sh"), ...args], {
    env: { PATH: process.env.PATH ?? "", LINT_ESLINT_BIN: fake, FAIL_ON: failOn ?? "" },
    encoding: "utf8",
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // no call at all
  }
  return { status: r.status, calls };
}

describe("infra/ci/lint.sh", () => {
  it("with directories: one ESLint process per directory, and only those", () => {
    const dirs = ["packages/contracts", "apps/api", "infra"];
    const { status, calls } = run(dirs);
    expect(status).toBe(0);
    expect(calls).toEqual(dirs.map((d) => `--no-error-on-unmatched-pattern ${d}`));
  });

  it("with directories: a failing directory fails the script and stops it", () => {
    const { status, calls } = run(["packages/contracts", "apps/api", "infra"], "apps/api");
    expect(status).not.toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("without arguments: every apps/* and packages/* directory, then one process for the rest", () => {
    const { status, calls } = run([]);
    expect(status).toBe(0);
    expect(calls.at(-1)).toContain("--ignore-pattern");
    expect(
      calls.slice(0, -1).every((c) => /^--no-error-on-unmatched-pattern (apps|packages)\//.test(c)),
    ).toBe(true);
    expect(calls.length).toBeGreaterThan(10);
  });
});
