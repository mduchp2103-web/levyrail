// infra/ops/account-lock.sh, the checks of its arguments (R8-4, audit round 3): LABEL and REASON are kept
// for good in the kill-switch rows, so an e-mail address in them would outlive an erasure. The script
// refuses an "@" (also the fullwidth one) in either, before it reads any database setting.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../ops/account-lock.sh");
const ACCOUNT = "6f1f2b0a-0d0e-4a3c-9d3b-1b1b1b1b1b1b";
const run = (args: string[]) => {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

describe("account-lock.sh: no address in the operator's note", () => {
  it.each([
    ["lock", "label", ["ops@example.test", "request 4711"]],
    ["lock", "reason", ["ops:on-call", "mail from jane.doe@example.test"]],
    ["unlock", "reason", ["ops:on-call", "jane.doe＠example.test"]],
  ])(
    "%s refuses an @ in the %s with exit 2 and a line that does not repeat it",
    (action, _w, rest) => {
      const r = run([action, ACCOUNT, ...rest]);
      expect(r.code).toBe(2);
      expect(r.out).toContain("must not contain an e-mail address");
      expect(r.out).not.toContain("example.test");
    },
  );

  it.each(["bước 4711, là yêu cầu", "pan ż 4711"])(
    "does not take a letter for an @ without a UTF-8 locale: %s",
    (note) => {
      const r = run(["lock", ACCOUNT, "ops:on-call", note]);
      expect(r.out).not.toContain("must not contain an e-mail address");
      expect(r.out).toContain("MIGRATION_DATABASE_URL");
    },
  );

  it("gets past the check with a note that holds no @ (it then stops on the missing database setting)", () => {
    const r = run(["lock", ACCOUNT, "ops:on-call", "request 4711"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("MIGRATION_DATABASE_URL");
  });
});
