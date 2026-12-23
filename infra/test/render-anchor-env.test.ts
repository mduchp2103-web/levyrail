// render.yaml and the anchor wallets (ADR-023 §5.1, §5.3, §5.4). Configuration only. Two-tenant data: N/A.
// What is pinned: the chains, the two anchor keys, the floors and the fee caps are typed by hand (no value,
// so a Blueprint operation cannot put a mainnet value on staging) and exist on the worker only, never on
// the API, MCP, migrate, web, probe or backup; the names are the ones the worker reads; no anchor key is a
// literal in the file; the anchor keys are not the receipt-signing key.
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

/** Names fixed by ADR-023 §5.3 and §5.4 and by the worker PR (C1, levyrail-ops #1, 17/12). */
const WORKER_ONLY = [
  "LEVYRAIL_ANCHOR_CHAINS",
  "LEVYRAIL_ANCHOR_KEY_BASE",
  "LEVYRAIL_ANCHOR_KEY_SOLANA",
  "LEVYRAIL_ANCHOR_MIN_BALANCE_BASE",
  "LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA",
  "LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE",
  "LEVYRAIL_ANCHOR_CU_PRICE_SOLANA",
  "LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA",
  "LEVYRAIL_ANCHOR_SIGNER_BASE",
  "LEVYRAIL_ANCHOR_CDP_API_KEY_ID",
  "LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET",
  "LEVYRAIL_ANCHOR_CDP_WALLET_SECRET",
  "LEVYRAIL_ANCHOR_CDP_ADDRESS",
] as const;

const named = (key: string) =>
  blueprint.services
    .map((s) => ({ service: s.name, vars: (s.envVars ?? []).filter((v) => v.key === key) }))
    .filter((x) => x.vars.length > 0);

describe("anchor wallet variables in render.yaml (ADR-023)", () => {
  it("each is typed by hand on the worker and on no other service, one entry, nothing else in it", () => {
    for (const key of WORKER_ONLY)
      expect(named(key), key).toEqual([
        { service: "levyrail-worker", vars: [{ key, sync: false }] },
      ]);
  });

  it("the anchor family holds these thirteen and the published-addresses list of ADR-023 §5.4 (added by the route PR, API and worker), and nothing else", () => {
    const allowed = new Set<string>([...WORKER_ONLY, "LEVYRAIL_ANCHOR_ADDRESSES"]);
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (v.key?.startsWith("LEVYRAIL_ANCHOR_") === true)
          expect(allowed.has(v.key), `${s.name} ${v.key}`).toBe(true);
  });

  it("no anchor variable has a value, a generated value or a database reference, and no key material is in the file", () => {
    for (const s of blueprint.services)
      for (const v of s.envVars ?? [])
        if (v.key?.startsWith("LEVYRAIL_ANCHOR_") === true) {
          expect(v.value, `${s.name} ${v.key}`).toBeUndefined();
          expect(v.generateValue, `${s.name} ${v.key}`).toBeUndefined();
          expect(v.fromDatabase, `${s.name} ${v.key}`).toBeUndefined();
        }
    // the receipt-signing key's shape (the anchor keys' own format is C1's, runbook §8): an Ed25519 PKCS#8 DER in base64 starts with this prefix; no literal key may be in the file
    expect(text).not.toContain("MC4CAQAwBQYDK2VwBCIEI");
  });

  it("the anchor keys are not the receipt-signing key and have their own names", () => {
    expect(named("LEVYRAIL_RECEIPT_SIGNING_KEY").map((x) => x.service)).toEqual([
      "levyrail-worker",
    ]);
    expect(WORKER_ONLY.filter((k) => k.includes("RECEIPT"))).toEqual([]);
  });
});
