// render.yaml and LEVYRAIL_VERIFY_HASH_KEY (ADR-032 §3.5, C13 levyrail-ops #4 7999910314). Configuration
// only. Two-tenant data: N/A. What is pinned: the variable is on the API only (the worker never hashes
// `expected`), it is typed by hand (`sync: false`, no value, so a Blueprint operation cannot put a key
// in the file), and it is a different variable from the vault key.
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
const KEY = "LEVYRAIL_VERIFY_HASH_KEY";

describe("render.yaml and LEVYRAIL_VERIFY_HASH_KEY", () => {
  it("is on levyrail-api only, once", () => {
    const where = blueprint.services
      .map((s) => ({ name: s.name, n: (s.envVars ?? []).filter((v) => v.key === KEY).length }))
      .filter((x) => x.n > 0);
    expect(where).toEqual([{ name: "levyrail-api", n: 1 }]);
  });

  it("is typed by hand: sync false, no value, not generated, not from the database", () => {
    const api = blueprint.services.find((s) => s.name === "levyrail-api");
    const v = (api?.envVars ?? []).find((e) => e.key === KEY);
    expect(v).toEqual({ key: KEY, sync: false });
  });

  it("no file line carries a 64-hex value for it", () => {
    expect(text).not.toMatch(/LEVYRAIL_VERIFY_HASH_KEY\s*\n\s*value:/);
    expect(text).not.toMatch(new RegExp(`${KEY}[^\\n]*[0-9a-f]{64}`));
  });
});
