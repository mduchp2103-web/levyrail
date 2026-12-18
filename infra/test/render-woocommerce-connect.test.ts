// The WooCommerce connect switch in the Blueprint (ADR-011c; docs/runbook/woocommerce.md §8):
// it is on the API service only, and its committed value is "off", which the API's own reader
// accepts. Turning it on is a by-hand dashboard change, never a commit.
// Two-tenant data: N/A (configuration only).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { woocommerceConnectEnabled } from "../../apps/api/src/woocommerce-connect/config.js";

interface EnvVar {
  key?: string;
  value?: string;
}
interface Service {
  name: string;
  envVars?: EnvVar[];
}

const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as { services: Service[] };
const KEY = "LEVYRAIL_WOOCOMMERCE_CONNECT";
const withKey = (s: Service) => (s.envVars ?? []).filter((e) => e.key === KEY);

describe("the WooCommerce connect switch in render.yaml", () => {
  it("is declared once, on the API service, with the value off", () => {
    const holders = blueprint.services.filter((s) => withKey(s).length > 0);
    expect(holders.map((s) => s.name)).toEqual(["levyrail-api"]);
    expect(holders.flatMap(withKey)).toEqual([{ key: KEY, value: "off" }]);
  });

  it("is a value the API accepts, and it keeps the routes off", () => {
    const committed = blueprint.services.flatMap(withKey)[0]?.value;
    expect(woocommerceConnectEnabled({ [KEY]: committed })).toBe(false);
  });
});
