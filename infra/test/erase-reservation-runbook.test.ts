// ADR-022 §5 item 11: the runbook says an erasure request about a person runs both erase-account.sh
// and erase-reservation.sh, the monthly expiry step is there, and the script's usage and the runbook
// agree on the two modes. Documents only; two-tenant data: N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(import.meta.dirname, "../..", p), "utf8");
const runbook = read("docs/runbook/erase-reservation.md");
const account = read("docs/runbook/erase-account.md");
const script = read("infra/ops/erase-reservation.sh");

describe("the erase-reservation runbook", () => {
  it("an erasure request about a person runs both commands, in both runbooks", () => {
    expect(runbook).toContain("infra/ops/erase-reservation.sh -");
    expect(runbook).toContain("docs/runbook/erase-account.md");
    expect(runbook).toMatch(/run both commands/);
    expect(account).toContain("erase-account.sh");
    expect(account).toContain("erase-reservation.sh");
    expect(account).toContain("docs/runbook/erase-reservation.md");
  });

  it("has the monthly expiry step with the dry run before the real one, and the backup and restore notes", () => {
    const dry = runbook.indexOf("--older-than-months 12\n");
    const real = runbook.indexOf("--older-than-months 12 --execute");
    expect(dry).toBeGreaterThan(-1);
    expect(real).toBeGreaterThan(dry);
    expect(runbook).toMatch(/Database backups keep a deleted row until their own expiry/);
    expect(runbook).toMatch(/After a \*\*restore\*\*/);
  });

  it("never puts an address on a command line: every example reads it from standard input", () => {
    const examples = runbook
      .split("\n")
      .filter((l) => /^\s*(printf .*\| )?infra\/ops\/erase-reservation\.sh/.test(l));
    expect(examples.length).toBeGreaterThan(3);
    for (const line of examples) {
      if (line.includes("--older-than-months")) continue;
      expect(line, line).toContain("printf");
      expect(line, line).toMatch(/erase-reservation\.sh -( .*)?$/);
    }
  });

  it("the script and the runbook name the same two modes and the same bounds", () => {
    expect(script).toContain("--older-than-months N");
    expect(script).toContain("1 to 120");
    expect(runbook).toContain("--older-than-months 12");
  });
});
