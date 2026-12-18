// ADR-023 §5.4, issue #1651: one parser of `LEVYRAIL_ANCHOR_ADDRESSES` for the API and the worker.
// The cases are those of `apps/api/test/anchor-addresses.test.ts` (`parseAnchorAddresses`), without
// the issuer: a list with a closed entry and an open one is kept whole and sorted; production names
// mainnets only and every other environment test networks only; an unknown environment names none;
// what the contract refuses is refused whole, with a fixed word and never a value.
import { describe, expect, it } from "vitest";
import { parseAnchorAddressList } from "../src/api/index.js";

const BASE = "eip155:8453";
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE_TEST = "eip155:84532";
const SOL_TEST = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const EVM_A = `0x${"a".repeat(40)}`;
const EVM_B = `0x${"b".repeat(40)}`;
const SOL_A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2027-03-01T00:00:00.000Z";
const T3 = "2027-06-01T00:00:00.000Z";
const e = (chain: string, address: string, from: string, until: string | null) => ({
  chain,
  address,
  from,
  until,
});
const list = (...x: ReturnType<typeof e>[]) => JSON.stringify(x);
const refused = (reason: string) => ({ ok: false, reason });

describe("parseAnchorAddressList (ADR-023 §5.4, #1651)", () => {
  it("keeps a closed entry and an open one together, sorted by chain then from, whatever the order given", () => {
    const raw = list(e(SOL, SOL_A, T1, null), e(BASE, EVM_B, T2, null), e(BASE, EVM_A, T1, T2));
    const r = parseAnchorAddressList(raw, "production");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.addresses.map((x) => [x.chain, x.address, x.until])).toEqual([
      [BASE, EVM_A, T2],
      [BASE, EVM_B, null],
      [SOL, SOL_A, null],
    ]);
  });

  it("production refuses a test network; staging and development refuse a mainnet", () => {
    for (const env of ["staging", "development"]) {
      expect(parseAnchorAddressList(list(e(BASE_TEST, EVM_A, T1, null)), env).ok).toBe(true);
      expect(parseAnchorAddressList(list(e(SOL_TEST, SOL_A, T1, null)), env).ok).toBe(true);
      expect(parseAnchorAddressList(list(e(BASE, EVM_A, T1, null)), env)).toEqual(
        refused("network_not_allowed"),
      );
      expect(parseAnchorAddressList(list(e(SOL, SOL_A, T1, null)), env)).toEqual(
        refused("network_not_allowed"),
      );
    }
    expect(parseAnchorAddressList(list(e(BASE_TEST, EVM_A, T1, null)), "production")).toEqual(
      refused("network_not_allowed"),
    );
    const mixed = list(e(BASE, EVM_A, T1, null), e(SOL_TEST, SOL_A, T1, null));
    expect(parseAnchorAddressList(mixed, "production")).toEqual(refused("network_not_allowed"));
  });

  it("an unset, empty or unknown environment names no network", () => {
    for (const env of [undefined, "", "prod", "Production", "test"])
      expect(parseAnchorAddressList(list(e(BASE, EVM_A, T1, null)), env), String(env)).toEqual(
        refused("environment_unknown"),
      );
  });

  it("refuses, whole, what the contract refuses (never trims a list to what looks right)", () => {
    const cases: [string, string, string][] = [
      [
        "overlapping windows",
        list(e(BASE, EVM_A, T1, T3), e(BASE, EVM_B, T2, null)),
        "list_invalid",
      ],
      [
        "two open entries",
        list(e(BASE, EVM_A, T1, null), e(BASE, EVM_B, T2, null)),
        "list_invalid",
      ],
      ["same from twice", list(e(BASE, EVM_A, T1, T2), e(BASE, EVM_B, T1, null)), "list_invalid"],
      ["until not after from", list(e(BASE, EVM_A, T2, T1)), "entry_invalid"],
      ["a Solana address on Base", list(e(BASE, SOL_A, T1, null)), "entry_invalid"],
      ["an EVM address on Solana", list(e(SOL, EVM_A, T1, null)), "entry_invalid"],
      ["a mixed-case EVM address", list(e(BASE, `0x${"A".repeat(40)}`, T1, null)), "entry_invalid"],
      ["a chain off the list", list(e("eip155:1", EVM_A, T1, null)), "entry_invalid"],
      [
        "an unknown key",
        JSON.stringify([{ ...e(BASE, EVM_A, T1, null), note: "x" }]),
        "entry_invalid",
      ],
    ];
    for (const [name, raw, reason] of cases)
      expect(parseAnchorAddressList(raw, "production"), name).toEqual(refused(reason));
    const many = Array.from({ length: 101 }, (_, i) =>
      e(
        BASE,
        EVM_A,
        new Date(Date.UTC(2026, 0, 1 + 2 * i)).toISOString(),
        new Date(Date.UTC(2026, 0, 2 + 2 * i)).toISOString(),
      ),
    );
    expect(parseAnchorAddressList(JSON.stringify(many), "production")).toEqual(
      refused("list_invalid"),
    );
  });

  it("refuses a value that is not a JSON array, or is too long, with a fixed word and no value", () => {
    expect(parseAnchorAddressList("{", "production")).toEqual(refused("not_json"));
    expect(parseAnchorAddressList("{}", "production")).toEqual(refused("not_an_array"));
    expect(parseAnchorAddressList(" ".repeat(32_769), "production")).toEqual(refused("too_long"));
    expect(parseAnchorAddressList(`[${" ".repeat(32_766)}]`, "production")).toEqual({
      ok: true,
      addresses: [],
    });
    expect(parseAnchorAddressList("[null]", "production")).toEqual(refused("entry_invalid"));
  });

  it("an empty list is valid (nothing anchored yet)", () => {
    expect(parseAnchorAddressList("[]", "staging")).toEqual({ ok: true, addresses: [] });
  });

  it("checks in a fixed order: environment, length, JSON, array, each entry, network, list", () => {
    expect(parseAnchorAddressList(" ".repeat(40_000), "prod")).toEqual(
      refused("environment_unknown"),
    );
    expect(parseAnchorAddressList("{", undefined)).toEqual(refused("environment_unknown"));
    expect(parseAnchorAddressList(`{${" ".repeat(40_000)}`, "production")).toEqual(
      refused("too_long"),
    );
    const testEntry = e(BASE_TEST, EVM_A, T1, null);
    expect(parseAnchorAddressList(JSON.stringify([null, testEntry]), "production")).toEqual(
      refused("entry_invalid"),
    );
    // a test entry in production with overlapping windows: the network word, not the list word
    const both = list(e(BASE_TEST, EVM_A, T1, T3), e(BASE_TEST, EVM_B, T2, null));
    expect(parseAnchorAddressList(both, "production")).toEqual(refused("network_not_allowed"));
  });

  it("returns every entry as given, whole; a list already sorted comes back unchanged", () => {
    const sorted = [e(BASE, EVM_A, T1, T2), e(BASE, EVM_B, T2, null), e(SOL, SOL_A, T1, null)];
    expect(parseAnchorAddressList(JSON.stringify(sorted), "production")).toEqual({
      ok: true,
      addresses: sorted,
    });
  });
});
