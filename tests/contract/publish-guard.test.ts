// The published packages are packed only by pnpm, which applies `publishConfig` (the `dist`
// exports) and rewrites `workspace:` versions. Packed by npm or yarn, the tarball points at `src/`,
// which it does not hold, and cannot be imported. `prepack` refuses any other packer, then builds
// `dist` fresh. `--ignore-scripts` skips `prepack` and so bypasses this guard; the tarball checks of
// the publish steps stay the gate for that case. One test over all six keeps them equal.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PACKAGES = [
  "sdk-ts",
  "mcp-server",
  "ai-sdk",
  "langchain",
  "claude-agent-sdk",
  "openai-agents",
] as const;

const manifest = (p: string) =>
  JSON.parse(
    readFileSync(new URL(`../../packages/${p}/package.json`, import.meta.url), "utf8"),
  ) as { scripts: Record<string, string | undefined>; files: string[] };

const run = (guard: string, agent: string) =>
  spawnSync("sh", ["-c", guard], {
    env: { ...process.env, npm_config_user_agent: agent },
    encoding: "utf8",
  });

describe.each(PACKAGES)("publishing %s: pnpm only, from a fresh build", (p) => {
  const pkg = manifest(p);
  const parts = (pkg.scripts.prepack ?? "").split(" && ");
  const guard = parts[0] ?? "";

  it("is exactly the guard, then the build", () => {
    expect(parts).toHaveLength(2);
    expect(parts[1]).toBe("pnpm run build");
  });
  it("is the same guard in every package", () => {
    expect(guard).toBe((manifest("sdk-ts").scripts.prepack ?? "").split(" && ")[0]);
  });
  it("refuses npm, yarn and an unknown packer", () => {
    for (const agent of ["npm/10.9.2 node/v24.1.0 linux x64", "yarn/4.5.0 npm/? node/v24", ""]) {
      expect(run(guard, agent).status, agent).toBe(1);
    }
  });
  it("lets pnpm pack", () => {
    expect(run(guard, "pnpm/10.28.0 npm/? node/v24.1.0 linux x64").status).toBe(0);
  });
  it("ships dist and never src or tests", () => {
    expect(pkg.files).toContain("dist");
    expect(pkg.files.some((f) => /^(src|test)/.test(f))).toBe(false);
  });
});
