// ADR-012 §2.1; docs/debut/f7-vat-spec.md §2, §7: the VAT facts of a proposal are part of the
// snapshot when given, and absent (not null) when not. Two tenants where an id is involved.
import { jcs } from "@levyrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type ActionSnapshotInput,
  type Estimate,
  SnapshotError,
  actionSnapshot,
  proposeFingerprint,
} from "../src/index.js";

const ORG_A = "0193a000-0000-7000-8000-00000000000a";
const ORG_B = "0193a000-0000-7000-8000-00000000000b";
const AGENT_A = "0193a000-0000-7000-8000-0000000000a1";
const AGENT_B = "0193a000-0000-7000-8000-0000000000b1";
/** The hash of this input before `vat` existed (snapshot.test.ts): it must never change. */
const HASH_WITHOUT_VAT = "9c3c7bcdf1665d1cf7146e166936b6fe13805cfd586ef0eaff21c1e7d51d6b90";
/** Pinned: the same input with the facts below. */
const HASH_WITH_VAT = "11f7842998eefa04aff49b500776a5452622b5af2a5734ab83aa5547d006dcb5";

const estimate: Estimate = {
  state: "known",
  amount_micros: "250000",
  currency: "USD",
  basis: "customer_estimate",
};
const base = (over: Partial<ActionSnapshotInput> = {}): ActionSnapshotInput => ({
  action_type: "http.request",
  execution_mode: "delegated",
  org_id: ORG_A,
  agent_id: AGENT_A,
  payload_schema: "levyrail.http_request.v1",
  payload: {
    method: "POST",
    url: "https://api.example.com/v1/orders",
    summary: "Create order 1234",
    verification: {
      check: "http_check",
      url: "https://shop.example.com/orders/1234",
      expect: { status: 200 },
    },
  },
  target: { host: "api.example.com", url: "https://api.example.com/v1/orders" },
  estimate,
  expires_at: "2026-12-10T10:00:00.000Z",
  ...over,
});
const facts = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
  net_amount: "100000000",
  currency: "EUR",
} as const;
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SnapshotError) return `${e.code}:${e.field}`;
    throw e;
  }
  throw new Error("expected an error");
};

describe("actionSnapshot with VAT facts", () => {
  it("without facts the snapshot has no `vat` key and the hash is what it was", () => {
    const { snapshot, hash } = actionSnapshot(base());
    expect("vat" in snapshot).toBe(false);
    expect(jcs(snapshot)).not.toContain("vat");
    expect(hash).toBe(HASH_WITHOUT_VAT);
    // `undefined` given explicitly is the same as not given.
    const explicit = actionSnapshot(base({ vat: undefined }));
    expect("vat" in explicit.snapshot).toBe(false);
    expect(explicit.hash).toBe(HASH_WITHOUT_VAT);
  });

  it("with facts they are a key of the snapshot, exactly as given, and the hash is bound to them", () => {
    const { snapshot, hash } = actionSnapshot(base({ vat: facts }));
    expect(snapshot.vat).toEqual(facts);
    expect(jcs(snapshot)).toContain(
      '"vat":{"currency":"EUR","customer_country":"DE","customer_kind":"business",' +
        '"customer_territory":"mainland","customer_vat_id":"DE123456789","net_amount":"100000000",' +
        '"single_establishment":true,"supplier_country":"PL","supply_kind":"electronic_service"}',
    );
    expect(hash).toBe(HASH_WITH_VAT);
    expect(hash).not.toBe(HASH_WITHOUT_VAT);
    // Key order does not matter; every fact does.
    const reordered = Object.fromEntries(Object.entries(facts).reverse());
    expect(actionSnapshot(base({ vat: reordered as typeof facts })).hash).toBe(hash);
    const variants = [
      { ...facts, customer_country: "FR" },
      { ...facts, supplier_country: "DE" },
      { ...facts, customer_kind: "consumer" },
      { ...facts, customer_vat_id: "DE123456788" },
      { ...facts, single_establishment: false },
      { ...facts, customer_territory: "unknown" },
      { ...facts, net_amount: "100000001" },
      { ...facts, small_supplier_threshold: "unknown" },
      { ...facts, supply_kind: "goods" },
    ];
    const hashes = variants.map((vat) => actionSnapshot(base({ vat: vat as typeof facts })).hash);
    expect(new Set([hash, ...hashes]).size).toBe(variants.length + 1);
  });

  it("two tenants with the same facts never share a hash", () => {
    expect(actionSnapshot(base({ vat: facts })).hash).not.toBe(
      actionSnapshot(base({ vat: facts, org_id: ORG_B, agent_id: AGENT_B })).hash,
    );
  });

  it.each([
    ["an unknown field", { ...facts, requester: "PL1234567890" }],
    ["a missing required fact", { ...facts, supply_kind: undefined }],
    ["an amount as a number", { ...facts, net_amount: 100 }],
    ["an amount without its currency", { ...facts, currency: undefined }],
    ["a lower-case country", { ...facts, customer_country: "de" }],
    ["null", null],
    ["a list", [facts]],
    ["a string", "PL"],
  ])("refuses %s", (_n, vat) => {
    expect(code(() => actionSnapshot(base({ vat: vat as unknown as typeof facts })))).toBe(
      "invalid_field:vat",
    );
  });

  it("a managed action refuses the facts", () => {
    expect(code(() => actionSnapshot(base({ execution_mode: "managed", vat: facts })))).toBe(
      "invalid_field:vat",
    );
  });
});

describe("proposeFingerprint with VAT facts", () => {
  const sent = {
    type: "http.request",
    execution_mode: "delegated",
    payload: base().payload,
    estimate: { amount_micros: "250000", currency: "USD" },
  } as const;
  /** The fingerprint of this body before `vat` existed, computed on main. */
  const FINGERPRINT_WITHOUT_VAT =
    "5c7e5c39a6774ae3fb14b0395a5780b480fe8fa6447d3444198c289d48e399ee";

  it("is unchanged without facts and bound to them with", () => {
    expect(proposeFingerprint(sent)).toBe(FINGERPRINT_WITHOUT_VAT);
    expect(proposeFingerprint({ ...sent, vat: undefined })).toBe(FINGERPRINT_WITHOUT_VAT);
    const withFacts = proposeFingerprint({ ...sent, vat: facts });
    expect(withFacts).not.toBe(FINGERPRINT_WITHOUT_VAT);
    expect(proposeFingerprint({ ...sent, vat: { ...facts, customer_country: "FR" } })).not.toBe(
      withFacts,
    );
    const reordered = Object.fromEntries(Object.entries(facts).reverse());
    expect(proposeFingerprint({ ...sent, vat: reordered })).toBe(withFacts);
  });
});
