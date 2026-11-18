// No source file outside the asset registry may carry a token contract address or the decimals
// of a specific asset: those come only from packages/assets/registry/assets.yaml.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRegistry, parseAssetId } from "../src/index.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * Scanned: source code and data of every package and app, and the scenarios.
 * Not scanned: the registry itself, tests and their fixtures, docs (decision notes cite the
 * official addresses), dependencies, and the frozen migration 0006, whose one-off data map
 * converts old symbol rows to asset ids.
 */
const SKIP_DIRS = new Set(["node_modules", "coverage", "dist", "test", "registry", "docs", ".git"]);
const SKIP_FILES = new Set(["packages/db/drizzle/0006_asset_ids_wallets_per_org.sql"]);
const TEXT = /\.(ts|js|mjs|json|ya?ml|sql|csv|md)$/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return SKIP_DIRS.has(name) ? [] : files(p);
    return TEXT.test(name) && !SKIP_FILES.has(relative(ROOT, p)) ? [p] : [];
  });
}

const scanned = ["packages", "apps", "scenarios"]
  .map((d) => join(ROOT, d))
  .filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  })
  .flatMap(files);

describe("source scan", () => {
  it("scans the code base", () => {
    expect(scanned.some((f) => f.endsWith("packages/connectors/src/ingest.ts"))).toBe(true);
  });

  it("no token contract address outside the registry", () => {
    const addresses = loadRegistry()
      .assets.map((a) => parseAssetId(a.asset_id))
      .filter((p) => p.assetNamespace === "erc20" || p.assetNamespace === "token")
      .map((p) => ({ ref: p.assetReference, evm: p.assetNamespace === "erc20" }));
    const hits: string[] = [];
    for (const f of scanned) {
      const text = readFileSync(f, "utf8");
      const lower = text.toLowerCase();
      for (const a of addresses)
        if (a.evm ? lower.includes(a.ref) : text.includes(a.ref))
          hits.push(`${relative(ROOT, f)}: ${a.ref}`);
    }
    expect(hits).toEqual([]);
  });

  it("no hard-coded decimals of a specific asset outside the registry", () => {
    const hits: string[] = [];
    for (const f of scanned.filter((x) => x.endsWith(".ts"))) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /\bdecimals\s*[:=]\s*\d/.test(line) ||
            /\basset\(\s*["'][^"']+["']\s*,\s*\d/.test(line)
          )
            hits.push(`${relative(ROOT, f)}:${String(i + 1)}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
