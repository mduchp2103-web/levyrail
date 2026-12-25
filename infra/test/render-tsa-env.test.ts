// render.yaml and the timestamp variables (ADR-035 §3.1, §3.3, §5). Configuration only. Two-tenant data: N/A.
// What is pinned: the four timestamp variables and the Builder Code are typed by hand (no value, so a
// Blueprint operation cannot put one environment's authority or credential on the other) and exist on
// the worker only, never on the API, MCP, migrate, web, probe, backup or landing; the family holds these
// five and nothing else; the credential never appears as a literal in the file.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface EnvVar {
  key?: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
  fromDatabase?: unknown;
}
interface Service {
  name: string;
  envVars?: EnvVar[];
}
const text = readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8");
const blueprint = parse(text) as { services: Service[] };

/** Names fixed by ADR-035 §3.1 (request and credential), §3.3 (checks) and §5 (suffix). */
const WORKER_ONLY = [
  "LEVYRAIL_TSA_URL",
  "LEVYRAIL_TSA_AUTH",
  "LEVYRAIL_TSA_POLICY_OID",
  "LEVYRAIL_TSA_TRUST",
  "LEVYRAIL_BASE_BUILDER_CODE",
] as const;

const named = (key: string) =>
  blueprint.services
    .map((s) => ({ service: s.name, vars: (s.envVars ?? []).filter((v) => v.key === key) }))
    .filter((x) => x.vars.length > 0);

describe("timestamp variables in render.yaml (ADR-035)", () => {
  it("each is typed by hand on the worker and on no other service, one entry, nothing else in it", () => {
    for (const key of WORKER_ONLY)
      expect(named(key), key).toEqual([
        { service: "levyrail-worker", vars: [{ key, sync: false }] },
      ]);
  });

  it("the family holds these five and nothing else, on any service", () => {
    const allowed = new Set<string>(WORKER_ONLY);
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (
          v.key?.startsWith("LEVYRAIL_TSA_") === true ||
          v.key?.startsWith("LEVYRAIL_BASE_") === true
        )
          expect(allowed.has(v.key), `${s.name} ${v.key}`).toBe(true);
  });

  it("no value of the family is written in the file (the credential, the URL and the trust anchor are typed in the dashboard)", () => {
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (WORKER_ONLY.includes(v.key as (typeof WORKER_ONLY)[number])) {
          expect(v.value, `${s.name} ${v.key}`).toBeUndefined();
          expect(v.generateValue, `${s.name} ${v.key}`).toBeUndefined();
          expect(v.fromDatabase, `${s.name} ${v.key}`).toBeUndefined();
        }
    // A backstop only (the exact checks above cover every value): no PEM block anywhere in the file.
    expect(text).not.toMatch(/-----BEGIN [A-Za-z0-9 ]+-----/);
  });
});
