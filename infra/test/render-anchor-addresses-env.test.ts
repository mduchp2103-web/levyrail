// render.yaml and the published anchor addresses (ADR-023 §5.4). Configuration only. Two-tenant data: N/A.
// What is pinned: `LEVYRAIL_ANCHOR_ADDRESSES` is typed by hand (no value, so staging and production never
// share a list by copy and a Blueprint operation cannot put a mainnet list on staging), it exists on the
// API and the worker and on no other service, and no anchor key or address is a literal in the file.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
}
interface Service {
  name: string;
  envVars?: EnvVar[];
}
const text = readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8");
const blueprint = parse(text) as { services: Service[] };
const named = (key: string) =>
  blueprint.services
    .map((s) => ({ service: s.name, vars: (s.envVars ?? []).filter((v) => v.key === key) }))
    .filter((x) => x.vars.length > 0);

describe("anchor addresses in render.yaml (ADR-023 §5.4)", () => {
  it("the list is typed by hand on the API and the worker and on no other service, one entry each", () => {
    expect(named("LEVYRAIL_ANCHOR_ADDRESSES")).toEqual([
      { service: "levyrail-api", vars: [{ key: "LEVYRAIL_ANCHOR_ADDRESSES", sync: false }] },
      { service: "levyrail-worker", vars: [{ key: "LEVYRAIL_ANCHOR_ADDRESSES", sync: false }] },
    ]);
  });

  it("no literal address and no key material is in the file", () => {
    // an EVM address, a Solana address assigned to the variable, or a PKCS#8 DER prefix
    expect(text).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(text).not.toContain("MC4CAQAwBQYDK2VwBCIEI");
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (v.key?.startsWith("LEVYRAIL_ANCHOR_") === true) expect(v.value, v.key).toBeUndefined();
  });
});
