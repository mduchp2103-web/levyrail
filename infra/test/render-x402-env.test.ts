// render.yaml and the on-chain x402 check (ADR-019 §2.6, ADR-019a §3a.7). Configuration only.
// Two-tenant data: N/A. What is pinned: the chain read sources (a URL is a secret) are typed by hand
// and exist on the worker only; the mainnet switch is `off` in the file (turned on by hand in the
// dashboard) on exactly the API and the worker; no other service carries either.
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
) as {
  services: Service[];
};
const SOURCES = [
  "LEVYRAIL_CHAIN_RPC_BASE_1",
  "LEVYRAIL_CHAIN_RPC_BASE_2",
  "LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1",
  "LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2",
  "LEVYRAIL_CHAIN_RPC_SOLANA_1",
  "LEVYRAIL_CHAIN_RPC_SOLANA_2",
  "LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1",
  "LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2",
];

describe("x402 chain variables in render.yaml", () => {
  it("the two services these tests are about exist", () => {
    const names = blueprint.services.map((s) => s.name);
    expect(names).toContain("levyrail-api");
    expect(names).toContain("levyrail-worker");
  });

  it("the eight chain read sources are on the worker only, each typed by hand (no value, no generated value)", () => {
    for (const s of blueprint.services) {
      const has = (s.envVars ?? []).filter((v) => v.key?.startsWith("LEVYRAIL_CHAIN_"));
      if (s.name === "levyrail-worker") {
        expect(has.map((v) => v.key).sort()).toEqual([...SOURCES].sort());
        for (const v of has) expect(v, v.key).toEqual({ key: v.key, sync: false });
      } else {
        expect(has, s.name).toEqual([]);
      }
    }
  });

  it("the mainnet switch is off in the file, on the API and the worker and nowhere else", () => {
    for (const s of blueprint.services) {
      const has = (s.envVars ?? []).filter((v) => v.key === "LEVYRAIL_X402_MAINNET");
      if (s.name === "levyrail-api" || s.name === "levyrail-worker")
        expect(has, s.name).toEqual([{ key: "LEVYRAIL_X402_MAINNET", value: "off" }]);
      else expect(has, s.name).toEqual([]);
    }
  });
});
