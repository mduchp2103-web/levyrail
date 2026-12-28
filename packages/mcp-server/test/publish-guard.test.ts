// The package is published only by pnpm, which applies `publishConfig` (the `dist` exports) and
// rewrites `workspace:` versions. Packed by npm, the tarball points at `src/`, which it does not
// hold, and cannot be imported. `prepack` refuses any other packer, then builds `dist` fresh.
// `--ignore-scripts` skips `prepack` and so bypasses this guard; the tarball checks of the publish
// steps stay the gate for that case.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string | undefined>;
  files: string[];
};
const prepack = pkg.scripts.prepack ?? "";
const parts = prepack.split(" && ");
const guard = parts[0] ?? "";

const run = (agent: string) =>
  spawnSync("sh", ["-c", guard], {
    env: { ...process.env, npm_config_user_agent: agent },
    encoding: "utf8",
  });

describe("publishing: pnpm only, from a fresh build", () => {
  it("refuses npm, yarn and an unknown packer", () => {
    for (const agent of ["npm/10.9.2 node/v24.1.0 linux x64", "yarn/4.5.0 npm/? node/v24", ""]) {
      expect(run(agent).status, agent).toBe(1);
    }
  });
  it("is exactly the guard, then the build", () => {
    expect(parts).toHaveLength(2);
  });
  it("lets pnpm pack, then builds dist", () => {
    expect(run("pnpm/10.12.1 npm/? node/v24.1.0 linux x64").status).toBe(0);
    expect(prepack.endsWith(" && pnpm run build")).toBe(true);
  });
  it("ships dist and never src or tests", () => {
    expect(pkg.files).toContain("dist");
    expect(pkg.files.some((f) => /^(src|test)/.test(f))).toBe(false);
  });
});
