// The release job's command (render.yaml `levyrail-migrate`). On 6 Dec 2026 the staging run of
// `sh -c "tsx … && tsx … && tsx …"` ended `sh: 1: tsx apps/migrate/src/main.ts && …: not found`,
// exit 127: Render keeps the double quotes of `dockerCommand` as part of the text, so the inner
// shell read the whole chain as ONE command name and ran nothing. A command that needs no quoting
// does not depend on how Render splits the string: the chain lives in infra/ops/release.sh and
// the blueprint only says `sh infra/ops/release.sh`.
// Two-tenant data: N/A (configuration only).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../..");
const blueprint = parse(readFileSync(resolve(root, "render.yaml"), "utf8"), { merge: true }) as {
  services: { name: string; dockerCommand?: string }[];
};
const script = resolve(root, "infra/ops/release.sh");

describe("release job command", () => {
  it("no dockerCommand of the blueprint carries a quote character (Render does not unquote it)", () => {
    for (const s of blueprint.services)
      if (s.dockerCommand !== undefined)
        expect([s.name, /["'\\$&|;()<>`]/.test(s.dockerCommand)]).toEqual([s.name, false]);
  });

  it("levyrail-migrate runs one script that exists", () => {
    const cmd = blueprint.services.find((s) => s.name === "levyrail-migrate")?.dockerCommand;
    expect(cmd).toBe("sh infra/ops/release.sh");
    expect(existsSync(script)).toBe(true);
  });

  it("the script runs migrate, seed and roles-report in that order, and stops at the first failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-"));
    try {
      const log = join(dir, "calls.log");
      const fakeTsx = (exitFor: string): string => {
        const bin = join(dir, `bin-${exitFor || "ok"}`);
        execFileSync("mkdir", ["-p", bin]);
        const f = join(bin, "tsx");
        writeFileSync(
          f,
          `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" = "${exitFor}" ] && exit 3\nexit 0\n`,
        );
        chmodSync(f, 0o755);
        return bin;
      };
      const run = (exitFor: string): number => {
        writeFileSync(log, "");
        try {
          execFileSync("sh", [script], {
            cwd: root,
            env: { PATH: `${fakeTsx(exitFor)}:/usr/bin:/bin` },
            stdio: "pipe",
          });
          return 0;
        } catch (e) {
          return (e as { status: number }).status;
        }
      };
      const calls = (): string[] =>
        readFileSync(log, "utf8")
          .split("\n")
          .filter((l) => l !== "");

      expect(run("")).toBe(0);
      expect(calls()).toEqual([
        "apps/migrate/src/main.ts",
        "infra/seed/seed.ts",
        "infra/checks/roles-report.ts",
      ]);
      // A failing migrate must not seed or report; a failing seed must not report.
      expect(run("apps/migrate/src/main.ts")).toBe(3);
      expect(calls()).toEqual(["apps/migrate/src/main.ts"]);
      expect(run("infra/seed/seed.ts")).toBe(3);
      expect(calls()).toEqual(["apps/migrate/src/main.ts", "infra/seed/seed.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
