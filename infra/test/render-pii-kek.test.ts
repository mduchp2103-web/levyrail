// render.yaml and the vault key (ADR-028 §2.5; docs/runbook/pii-key.md). Configuration only. Two-tenant data: N/A.
// The API seals the secret of a webhook endpoint with LEVYRAIL_PII_KEK and the worker opens it to sign a delivery,
// so both services carry the entry, typed by hand (`sync: false`, never a value in git), and no other service
// does: the key opens every vault value, so it stays on the two processes that need it.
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
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as { services: Service[] };
const entries = (service: string) =>
  (blueprint.services.find((s) => s.name === service)?.envVars ?? []).filter(
    (v) => v.key === "LEVYRAIL_PII_KEK",
  );

describe("LEVYRAIL_PII_KEK", () => {
  it("is on the API and the worker, one entry each, and on no other service", () => {
    expect(entries("levyrail-api")).toHaveLength(1);
    expect(entries("levyrail-worker")).toHaveLength(1);
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api" && s.name !== "levyrail-worker")
        expect(entries(s.name), s.name).toEqual([]);
  });

  it("is typed by hand: no value in git, not generated, not synced", () => {
    for (const s of ["levyrail-api", "levyrail-worker"]) {
      const e = entries(s)[0];
      expect(e?.sync, s).toBe(false);
      expect(e?.value, s).toBeUndefined();
      expect(e?.generateValue, s).toBeUndefined();
    }
  });
});
