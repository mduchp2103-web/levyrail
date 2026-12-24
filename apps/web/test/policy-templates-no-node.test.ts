// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

/**
 * C5 walk 9, W9-1: the templates page crashed in the browser because its lazily loaded module
 * reached `node:crypto` through the contracts package (policy.ts → common.ts → cms-snapshot.ts →
 * jcs.ts). This walks every static import from `policy-templates-live.ts`, through the web app and
 * the workspace packages, and fails on any Node built-in the browser cannot load.
 */
const web = join(new URL("..", import.meta.url).pathname, "src");
const packages = join(web, "..", "..", "..", "packages");
const workspace: Readonly<Record<string, string>> = {
  "@levyrail/contracts": join(packages, "contracts", "src", "index.ts"),
  "@levyrail/contracts/api": join(packages, "contracts", "src", "api", "index.ts"),
  "@levyrail/money": join(packages, "money", "src", "index.ts"),
};
const builtins = new Set(builtinModules);

function target(from: string, spec: string): string | null {
  if (Object.hasOwn(workspace, spec)) return workspace[spec] ?? null;
  if (!spec.startsWith(".")) return null; // a third-party package, bundled for the browser
  const base = resolve(dirname(from), spec);
  for (const f of [
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    `${base}.ts`,
    join(base, "index.ts"),
  ])
    if (existsSync(f)) return f;
  throw new Error(`${from}: cannot resolve ${spec}`);
}

function walk(entry: string): { modules: number; node: string[] } {
  const seen = new Set<string>();
  const node: string[] = [];
  const queue = [entry];
  for (let f = queue.pop(); f !== undefined; f = queue.pop()) {
    if (seen.has(f)) continue;
    seen.add(f);
    // Static imports and re-exports only; `import type` is erased and dynamic imports load apart.
    const code = readFileSync(f, "utf8");
    for (const m of code.matchAll(
      /^\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm,
    )) {
      const spec = m[1] ?? "";
      if (spec.startsWith("node:") || builtins.has(spec))
        node.push(`${f.slice(packages.length - 8)} imports ${spec}`);
      const next = target(f, spec);
      if (next !== null) queue.push(next);
    }
  }
  return { modules: seen.size, node };
}

it("the templates page's module graph imports no Node built-in", () => {
  const { modules, node } = walk(join(web, "policy-templates-live.ts"));
  expect(modules).toBeGreaterThan(10); // the walk reached into the contracts package
  expect(node).toEqual([]);
});
