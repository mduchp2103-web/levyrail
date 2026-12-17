// render.yaml and the receipt keys on the dashboard's own origin (ADR-018 §6; levyrail#1433).
// The public receipt page reads `/.well-known/levyrail-receipt-keys.json` from its own origin, the
// same single-origin pattern as `/public/*` (ADR-002). Pinned: exactly that one path reaches the API,
// it goes to the API's own address path for path, it sits before the catch-all (or the page's
// `/index.html` would answer first), and no other `/.well-known/` path is proxied.
// Configuration only. Two-tenant data: N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Route {
  type: string;
  source: string;
  destination: string;
}
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as {
  services: { name: string; routes?: Route[] }[];
};
const KEYS = "/.well-known/levyrail-receipt-keys.json";
const web = blueprint.services.find((s) => s.name === "levyrail-web");
const routes = web?.routes ?? [];

describe("the dashboard serves the receipt keys from its own origin", () => {
  it("rewrites exactly the keys path to the same path on the API's own address", () => {
    const found = routes.filter((r) => r.source === KEYS);
    expect(found).toEqual([
      {
        type: "rewrite",
        source: KEYS,
        destination: `https://levyrail-api.onrender.com${KEYS}`,
      },
    ]);
  });

  it("comes before the catch-all, which would otherwise answer with the page", () => {
    const keys = routes.findIndex((r) => r.source === KEYS);
    const catchAll = routes.findIndex((r) => r.source === "/*");
    expect(keys).toBeGreaterThanOrEqual(0);
    expect(catchAll).toBeGreaterThan(keys);
  });

  it("proxies no other /.well-known/ path, and no wildcard that would cover one", () => {
    const wellKnown = routes.filter((r) => r.source.startsWith("/.well-known/"));
    expect(wellKnown.map((r) => r.source)).toEqual([KEYS]);
    // A `*` in any source starting at /.well-known (`/.well-known*`, `/.well-known/*`) covers more than one file.
    for (const r of routes)
      if (r.source.startsWith("/.well-known")) expect(r.source).not.toContain("*");
  });
});
