// render.yaml and the managed proposal script (LEV-005, ADR-005 §2.10). Configuration only. Two-tenant data: N/A.
// The script run from the worker's shell counts the org's daily actions against the API's own quota, so the
// worker service must carry the same value as the API: if it did not, the script would use its default (100)
// and a production org could exceed the 20 a day the API enforces. What is pinned: the entry exists on the
// worker, is a literal the script accepts (`^[0-9]{1,6}$`), and equals the API's.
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
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as {
  services: Service[];
};
const entries = (service: string) =>
  (blueprint.services.find((s) => s.name === service)?.envVars ?? []).filter(
    (v) => v.key === "LEVYRAIL_FREE_DAILY_ACTIONS",
  );

describe("LEVYRAIL_FREE_DAILY_ACTIONS on the worker (LEV-005 managed proposal script)", () => {
  it("is on the API and the worker, one entry each, and on no other service", () => {
    expect(entries("levyrail-api")).toHaveLength(1);
    expect(entries("levyrail-worker")).toHaveLength(1);
    for (const s of blueprint.services)
      if (s.name !== "levyrail-api" && s.name !== "levyrail-worker")
        expect(entries(s.name), s.name).toEqual([]);
  });

  it("the worker's value is the API's, and is one the script accepts", () => {
    const api = entries("levyrail-api")[0]?.value;
    const worker = entries("levyrail-worker")[0]?.value;
    expect(worker).toBe(api);
    expect(worker).toMatch(/^[0-9]{1,6}$/);
  });
});
