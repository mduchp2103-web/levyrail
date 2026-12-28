// The packages that go to npm: what a person sees on the package's page there. The page shows the
// README without the repository around it, so a relative link is dead, and the text stays as it was on
// the day of the release. No package is published by this.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(root(path), "utf8");
const REPO = "https://github.com/mduchp2103-web/levyrail";
const PACKAGES = [
  "sdk-ts",
  "mcp-server",
  "ai-sdk",
  "langchain",
  "claude-agent-sdk",
  "openai-agents",
];

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  description: string;
  license: string;
  keywords: string[];
  homepage: string;
  bugs: string;
  repository: { url: string; directory: string };
  files: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  publishConfig: { access: string; exports: Record<string, Record<string, string>> };
}

describe.each(PACKAGES)("packages/%s", (dir) => {
  const pkg = JSON.parse(read(`packages/${dir}/package.json`)) as Manifest;
  const readme = read(`packages/${dir}/README.md`);

  it("says what it is and where it lives, in words a newcomer can read", () => {
    expect(pkg.private).toBeUndefined();
    expect(pkg.name).toMatch(/^@levyrail\/[a-z-]+$/);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.description).toMatch(/verif|check/);
    expect(pkg.description).not.toMatch(/ADR-|§|docs\//);
    expect(pkg.keywords).toContain("levyrail");
    expect(pkg.homepage).toBe(`${REPO}/tree/main/packages/${dir}#readme`);
    expect(pkg.bugs).toBe(`${REPO}/issues`);
    expect(pkg.repository).toMatchObject({ url: `git+${REPO}.git`, directory: `packages/${dir}` });
  });

  it("holds the built files and the licence only, and runs nothing at install", () => {
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE", "NOTICE"]);
    for (const file of pkg.files.slice(1))
      expect(existsSync(root(`packages/${dir}/${file}`))).toBe(true);
    for (const target of Object.values(pkg.publishConfig.exports["."] ?? {}))
      expect(target).toMatch(/^\.\/dist\//);
    expect(pkg.publishConfig.access).toBe("public");
    expect(
      Object.keys(pkg.scripts ?? {}).filter((s) => /^(pre|post)?install$|^prepare$/.test(s)),
    ).toEqual([]);
  });

  it("needs no private package of this repository", () => {
    for (const [name, version] of Object.entries(pkg.dependencies ?? {}))
      if (version.startsWith("workspace:")) expect(name).toBe("@levyrail/sdk");
  });

  it("names no review, finding, ticket or session: a comment ships in the built files and stays", () => {
    const internal =
      /\b(?:Codex|founder)\b|\bCX\d+|\b[RF]\d+[A-Z]*-\d+|\bC\d+(?:-\d+| on )|\bLEV-\d+|[ (]#\d{2,5}\b/;
    const files = readdirSync(root(`packages/${dir}/src`), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.startsWith("generated"))
      .map((f) => `packages/${dir}/src/${f}`);
    expect(files.length).toBeGreaterThan(0);
    for (const file of [...files, `packages/${dir}/README.md`])
      expect(
        read(file)
          .split("\n")
          .filter((line) => internal.test(line)),
        file,
      ).toEqual([]);
  });

  it("its README is right on npm: how to install it, and no link that is dead there", () => {
    expect(readme).toMatch(new RegExp(`${pkg.name}(\\s|"|\`)`));
    expect(readme).not.toMatch(/not on npm|not published/i);
    for (const [, target = ""] of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
      expect(target).toMatch(/^(https:\/\/|#)/);
      const [, kind, path = ""] = /\/levyrail\/(blob|tree)\/main\/([^#]+)/.exec(target) ?? [];
      if (kind === undefined) continue;
      expect(existsSync(root(path)), path).toBe(true);
      expect(statSync(root(path)).isDirectory(), path).toBe(kind === "tree");
    }
  });
});
