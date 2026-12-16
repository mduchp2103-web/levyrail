// render.yaml and the plan reservation route (ADR-022 §4, §6 item 3). Configuration only. Two-tenant
// data: N/A. What is pinned: the switch is `off` in the file (turned on by hand in the dashboard, after
// the erase script and the approved consent text) on the API and on no other service.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Service {
  name: string;
  envVars?: { key?: string; value?: string }[];
}
const blueprint = parse(
  readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8"),
) as { services: Service[] };

describe("the plan reservation switch in render.yaml", () => {
  it("is off in the file on the API, and no other service carries it", () => {
    for (const s of blueprint.services) {
      const has = (s.envVars ?? []).filter((v) => v.key === "LEVYRAIL_PLAN_RESERVATIONS");
      if (s.name === "levyrail-api")
        expect(has, s.name).toEqual([{ key: "LEVYRAIL_PLAN_RESERVATIONS", value: "off" }]);
      else expect(has, s.name).toEqual([]);
    }
  });
});
