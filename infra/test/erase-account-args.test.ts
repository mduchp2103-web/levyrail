// infra/ops/erase-account.sh, the checks of its arguments (R8-4, audit round 3): --by and --reason are
// the operator's note and are copied for good into the erasure request and its logs, so an e-mail
// address in them would outlive the erasure. The script refuses an "@" in either. These checks run
// before the script reads any database setting, so no database is needed.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../ops/erase-account.sh");
const PERSON = "6f1f2b0a-0d0e-4a3c-9d3b-1b1b1b1b1b1b";
const run = (args: string[]) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("erase-account.sh: no address in the operator's note", () => {
  it.each([
    ["--by", ["--by", "ops@example.test", "--reason", "customer request 4711"]],
    ["--reason", ["--by", "ops:on-call", "--reason", "mail from jane.doe@example.test"]],
  ])("refuses an @ in %s, with exit 2 and a line that does not repeat it", (_flag, rest) => {
    const r = run(["--person", PERSON, ...rest]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("must not contain an e-mail address");
    expect(r.out).not.toContain("example.test");
  });

  it("refuses before it does anything with --execute too", () => {
    const r = run([
      "--person",
      PERSON,
      "--by",
      "ops:on-call",
      "--reason",
      "jane＠example.test",
      "--execute",
    ]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("must not contain an e-mail address");
    expect(r.out).not.toContain("example.test");
  });

  it.each(["bước 4711, là yêu cầu", "pan ż 4711"])(
    "does not take a letter for an @ without a UTF-8 locale: %s",
    (note) => {
      const r = run(["--person", PERSON, "--by", "ops:on-call", "--reason", note]);
      expect(r.out).not.toContain("must not contain an e-mail address");
      expect(r.out).toContain("MIGRATION_DATABASE_URL");
    },
  );

  it("still gets past the check with a note that holds no @ (it then stops on the missing database setting)", () => {
    const r = run(["--person", PERSON, "--by", "ops:on-call", "--reason", "customer request 4711"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("MIGRATION_DATABASE_URL");
  });
});
