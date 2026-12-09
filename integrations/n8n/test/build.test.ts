// The build n8n loads (scripts/build.ts): CommonJS files at the paths the `n8n` field of
// package.json names, the SDK bundled in, `n8n-workflow` left to n8n. Built into a temporary
// directory and loaded with `require`, as n8n does.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENTRIES, buildNode } from "../scripts/build.js";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
  keywords: string[];
  n8n: { n8nNodesApiVersion: number; nodes: string[]; credentials: string[] };
};

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "levyrail-n8n-"));
  await buildNode(join(dir, "dist"));
}, 60_000);
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the n8n build", () => {
  it("the manifest names one node and one credential, and the package is a community node", () => {
    expect(pkg.keywords).toContain("n8n-community-node-package");
    expect(pkg.n8n).toEqual({
      n8nNodesApiVersion: 1,
      nodes: ["dist/nodes/Levyrail/Levyrail.node.js"],
      credentials: ["dist/credentials/LevyrailApi.credentials.js"],
    });
    expect(
      Object.keys(ENTRIES)
        .map((e) => `dist/${e}.js`)
        .sort(),
    ).toEqual([...pkg.n8n.nodes, ...pkg.n8n.credentials].sort());
  });

  it("every file the manifest names loads with require, as n8n loads it", () => {
    const req = createRequire(join(dir, "index.js"));
    const node = req(join(dir, pkg.n8n.nodes[0] ?? "")) as Record<string, new () => unknown>;
    const cred = req(join(dir, pkg.n8n.credentials[0] ?? "")) as Record<string, new () => unknown>;
    const levyrail = new (node.Levyrail ?? Object)() as { description: { name: string } };
    const api = new (cred.LevyrailApi ?? Object)() as { name: string };
    expect(levyrail.description.name).toBe("levyrail");
    expect(api.name).toBe("levyrailApi");
  });

  it("the SDK is inside the bundle; n8n-workflow is the one package left for n8n to provide", async () => {
    const code = await readFile(join(dir, pkg.n8n.nodes[0] ?? ""), "utf8");
    const required = [...code.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1] ?? "");
    const packages = new Set(required.filter((r) => !r.startsWith("node:") && !r.startsWith(".")));
    const builtins = new Set((await import("node:module")).builtinModules);
    expect([...packages].filter((p) => !builtins.has(p))).toEqual(["n8n-workflow"]);
    expect(code).not.toContain("@levyrail/sdk");
  });
});
