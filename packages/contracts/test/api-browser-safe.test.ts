// W9-1: the dashboard loads `@levyrail/contracts/api` in the browser (the policy templates page).
// Nothing that entry point reaches may import a `node:` module: Vite externalizes it, and the
// page fails ("node:crypto has been externalized for browser compatibility"). This test walks
// the static imports from the entry point, following relative imports only.
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
const IMPORT =
  /^\s*(?:import|export)\b[^"';]*?\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;

/** Every `node:` import reachable from `entry`, as "file -> specifier", and the files walked. */
const nodeImports = (entry: string): { found: string[]; walked: number } => {
  const seen = new Set<string>();
  const found: string[] = [];
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? "";
      if (spec.startsWith("node:")) found.push(`${relative(SRC, file)} -> ${spec}`);
      else if (spec.startsWith(".")) walk(resolve(dirname(file), spec.replace(/\.js$/, ".ts")));
    }
  };
  walk(resolve(SRC, entry));
  return { found, walked: seen.size };
};

describe("@levyrail/contracts/api is safe for the browser (W9-1)", () => {
  it("no module reachable from api/index.ts imports a node: module", () => {
    const { found, walked } = nodeImports("api/index.ts");
    expect(walked).toBeGreaterThan(10);
    expect(found).toEqual([]);
  });

  it("the walk does see node: imports where they are (the root entry reaches jcs.ts)", () => {
    expect(nodeImports("index.ts").found).toContain("jcs.ts -> node:crypto");
  });

  it("normalizeText is one function, whichever module it is imported from", async () => {
    const text = await import("../src/text.js");
    const snapshot = await import("../src/cms-snapshot.js");
    expect(snapshot.normalizeText).toBe(text.normalizeText);
    expect(text.normalizeText("e\u0301\r\nx\ry")).toBe("\u00e9\nx\ny");
  });
});
