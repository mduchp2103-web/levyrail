// What this file checks: the licence (MIT, and the notices the bundled Apache-2.0 SDK needs), no
// run-time dependencies (the SDK is bundled in), and a manifest that points at built files. It does
// NOT check n8n's verification scanner (`@n8n/scan-community-package`), which does not pass yet
// (see the README). Publishing itself is a separate decision.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNode } from "../scripts/build.js";

const here = (path: string): URL => new URL(`../${path}`, import.meta.url);
const root = (path: string): URL => new URL(`../../../${path}`, import.meta.url);
const text = (url: URL): Promise<string> => readFile(url, "utf8");

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  license: string;
  repository: { type: string; url: string; directory: string };
  keywords: string[];
  dependencies?: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  files: string[];
  scripts: Record<string, string>;
  publishConfig: { access: string };
  n8n: { nodes: string[]; credentials: string[] };
}
const pkg = JSON.parse(await text(here("package.json"))) as Manifest;

describe("the package.json of a published community node", () => {
  it("is public, named by n8n's rule, MIT, with a version and the repository it lives in", () => {
    expect(pkg.private).toBeUndefined();
    expect(pkg.name).toBe("@levyrail/n8n-nodes-levyrail");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.version).not.toBe("0.0.0");
    expect(pkg.license).toBe("MIT");
    expect(pkg.keywords).toContain("n8n-community-node-package");
    expect(pkg.repository.directory).toBe("integrations/n8n");
    expect(pkg.repository.url).toMatch(/^git\+https:\/\/github\.com\/[^/]+\/levyrail\.git$/);
    expect(pkg.publishConfig.access).toBe("public");
  });

  it("has no run-time dependency: the SDK is a build input, n8n-workflow is n8n's own", () => {
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.devDependencies["@levyrail/sdk"]).toBe("workspace:*");
    expect(pkg.peerDependencies).toEqual({ "n8n-workflow": "*" });
  });

  it("builds before it is packed, and ships the built files with the licence and notices", () => {
    expect(pkg.scripts["prepack"]).toBe("pnpm run build");
    expect([...pkg.files].sort()).toEqual(
      ["LICENSE", "LICENSE-APACHE-2.0", "NOTICE", "README.md", "dist"].sort(),
    );
    for (const file of pkg.files.filter((name) => name !== "dist")) {
      expect(existsSync(here(file)), file).toBe(true);
    }
    for (const file of [...pkg.n8n.nodes, ...pkg.n8n.credentials]) {
      expect(file.startsWith("dist/"), file).toBe(true);
    }
  });

  it("the packed manifest swaps the source entry points for the built ones (publishConfig.exports)", () => {
    expect(pkg.publishConfig).toEqual({
      access: "public",
      exports: { "./package.json": "./package.json" },
    });
  });
});

describe("the README status block (it becomes the npm page: the publish PR must rewrite it)", () => {
  it("says the package is not published yet, so a publish PR cannot leave it stale by accident", async () => {
    const readme = await text(here("README.md"));
    expect(readme).toContain("Status: not published yet.");
    expect(readme).not.toContain("separate go");
  });
});

describe("the licence of the package (maintainer approval of 24/12: MIT for this folder only)", () => {
  it("LICENSE is the MIT licence, and LICENSE-APACHE-2.0 is the SDK's licence, byte for byte", async () => {
    const mit = await text(here("LICENSE"));
    expect(mit.startsWith("MIT License\n")).toBe(true);
    expect(mit).toContain("Permission is hereby granted, free of charge");
    expect(mit).toBe(await text(root("examples/LICENSE")));
    expect(await text(here("LICENSE-APACHE-2.0"))).toBe(
      await text(root("packages/sdk-ts/LICENSE")),
    );
  });

  it("NOTICE names the licence of the package and of the bundled SDK, and carries the SDK's notice", async () => {
    const notice = await text(here("NOTICE"));
    expect(notice).toContain("MIT License");
    expect(notice).toContain("Apache License, Version 2.0");
    expect(notice).toContain("LICENSE-APACHE-2.0");
    // the SDK's own NOTICE lines, as they are in packages/sdk-ts/NOTICE
    const sdk = (await text(root("packages/sdk-ts/NOTICE"))).trim().split("\n").filter(Boolean);
    for (const line of sdk) expect(notice, line).toContain(line.trim());
  });

  it("LICENSING.md lists the folder under MIT and not under Apache", async () => {
    const licensing = await text(root("LICENSING.md"));
    const mit = licensing.indexOf("## Open source: MIT");
    const apache = licensing.indexOf("## Open source: Apache License 2.0");
    const row = licensing.indexOf("(integrations/n8n/)");
    const after = licensing.indexOf("## Before this change");
    expect(row).toBeGreaterThan(mit);
    expect(row).toBeLessThan(after);
    expect(licensing.slice(apache, mit)).not.toContain("integrations/n8n");
  });
});

describe("what the bundle contains", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "levyrail-n8n-pack-"));
    await buildNode(join(dir, "dist"));
  }, 60_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("holds the node's own code and the SDK, and no other package of this repository", async () => {
    for (const file of [...pkg.n8n.nodes, ...pkg.n8n.credentials]) {
      const code = await text(new URL(`file://${join(dir, file)}`));
      // esbuild marks each module it inlines with a comment of its path
      const modules = [...code.matchAll(/^\/\/ ((?:\.\.\/)*[\w@./-]+\.ts)$/gm)].map(
        (m) => m[1] ?? "",
      );
      expect(modules.length, file).toBeGreaterThan(0);
      for (const module of modules) {
        const own = module.startsWith("src/");
        const sdk = module.startsWith("../../packages/sdk-ts/src/");
        expect(own || sdk, `${file}: ${module}`).toBe(true);
      }
      expect(code, file).not.toContain("node_modules");
    }
  });
});
