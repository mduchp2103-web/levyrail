// ADR-032 §3.8 (coordinator, levyrail-ops #4 8006248922 point 3): GET /v1/usage gains, for a person,
// `api_keys: { limit, live }`, the org's keys against LEVYRAIL_FREE_MAX_KEYS. Additive and optional.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as api from "../../packages/contracts/src/api/index.js";

const base = {
  plan: "free",
  day: "2026-12-24",
  actions: { limit: 100, used: 3, remaining: 97, resets_at: "2026-12-25T00:00:00.000Z" },
};
const spec = readFileSync(new URL("../../docs/api-spec-v1.md", import.meta.url), "utf8");
const from = spec.indexOf("### 6.5 ");
const to = spec.indexOf("Every limited route answers");
const usage = spec.slice(from, to);

describe("GET /v1/usage: api_keys (ADR-032 §3.8)", () => {
  it("is optional, so an answer without it still parses (additive under the v1 freeze)", () => {
    expect(api.UsageResponse.safeParse(base).success).toBe(true);
  });

  it("takes limit and live, plain non-negative integers; live may exceed a lowered limit", () => {
    for (const k of [
      { limit: 10, live: 0 },
      { limit: 10, live: 10 },
      { limit: 3, live: 7 },
    ])
      expect(api.UsageResponse.parse({ ...base, api_keys: k }).api_keys).toEqual(k);
    for (const k of [
      { limit: 10 },
      { limit: 0, live: 0 },
      { limit: 10, live: -1 },
      { limit: 10, live: 1.5 },
      { limit: "10", live: 1 },
      { limit: 10, live: 1, org_id: "x" },
    ])
      expect(api.UsageResponse.safeParse({ ...base, api_keys: k }).success).toBe(false);
  });

  it("is written in spec §6.5: a person's view, LEVYRAIL_FREE_MAX_KEYS, unrevoked and not expired", () => {
    expect(from).toBeGreaterThanOrEqual(0);
    expect(to).toBeGreaterThan(from);
    const flat = usage.replace(/\s+/g, " ");
    expect(flat).toContain('`api_keys: { "limit", "live" }`');
    expect(flat).toContain("always absent for an agent key");
    expect(flat).toContain("unrevoked and not expired");
    expect(flat).toContain("`limit` is `LEVYRAIL_FREE_MAX_KEYS`");
    expect(flat).toContain(
      "the same count the `409` check uses (OAuth grants, ADR-011a §2.7, once they exist, counted by both)",
    );
  });
});
