// render.yaml and the signed receipts (ADR-018a §2.1, §2.2). Configuration only. Two-tenant data: N/A.
// What is pinned: the private key and its kid are typed by hand and exist on the worker only (no
// value, no generated value, no reference); the issuer is typed by hand on the API and the worker and
// on no other service, so staging and production never share one by copy.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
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

describe("signed-receipt variables in render.yaml", () => {
  it("the two services these tests are about exist", () => {
    const names = blueprint.services.map((s) => s.name);
    expect(names).toContain("levyrail-api");
    expect(names).toContain("levyrail-worker");
  });

  it("the private key and its kid are on the worker only, each typed by hand (nothing else in the entry)", () => {
    for (const key of ["LEVYRAIL_RECEIPT_SIGNING_KEY", "LEVYRAIL_RECEIPT_SIGNING_KID"])
      expect(named(key), key).toEqual([
        { service: "levyrail-worker", vars: [{ key, sync: false }] },
      ]);
  });

  it("the issuer is typed by hand on the API and the worker and on no other service", () => {
    expect(named("LEVYRAIL_RECEIPT_ISSUER")).toEqual([
      { service: "levyrail-api", vars: [{ key: "LEVYRAIL_RECEIPT_ISSUER", sync: false }] },
      { service: "levyrail-worker", vars: [{ key: "LEVYRAIL_RECEIPT_ISSUER", sync: false }] },
    ]);
  });

  it("no variable that mentions the private key is anywhere else, and no key material is in the file", () => {
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (v.key !== undefined && /RECEIPT.*(KEY|KID)/.test(v.key))
          expect(s.name, v.key).toBe("levyrail-worker");
    // a PKCS#8 DER of an Ed25519 key in base64 starts with this prefix; no literal value may
    expect(text).not.toContain("MC4CAQAwBQYDK2VwBCIEI");
  });
});
