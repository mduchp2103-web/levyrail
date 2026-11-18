import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  AssetRegistry,
  REGISTRY_FILE,
  UnknownAssetError,
  checkRegistry,
  findByChainAndAddress,
  getAsset,
  loadRegistry,
} from "../src/index.js";

const raw = (): Record<string, unknown> =>
  parse(readFileSync(REGISTRY_FILE, "utf8")) as Record<string, unknown>;
const USDC_BASE = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

describe("asset registry file", () => {
  it("is valid", () => {
    expect(checkRegistry(raw()).issues).toEqual([]);
    expect(loadRegistry().assets.length).toBeGreaterThan(0);
  });

  /**
   * Decimals of a published asset never change (a change would silently rescale every stored
   * amount). This list is frozen as of registry version 2026-11-18.1: add rows, never edit them.
   */
  it("keeps published decimals", () => {
    const frozen: Record<string, number> = {
      [USDC_BASE]: 6,
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": 6,
      "eip155:84532/erc20:0x036cbd53842c5426634e7929541ec2318f3dcf7e": 6,
      "eip155:8453/erc20:0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42": 6,
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr": 6,
      "eip155:8453/slip44:60": 18,
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/slip44:501": 9,
      "swift:0/iso4217:EUR": 2,
      "swift:0/iso4217:PLN": 2,
      "swift:0/iso4217:USD": 2,
      "swift:0/iso4217:JPY": 0,
      "swift:0/iso4217:KRW": 0,
    };
    for (const [id, d] of Object.entries(frozen)) expect(getAsset(id).decimals, id).toBe(d);
  });

  it("covers every tax currency of question Q05", () => {
    const q = readFileSync(new URL("../../../knowledge/questions.yaml", import.meta.url), "utf8");
    const q05 = (
      parse(q) as { questions: { id: string; fields: { key: string; values?: string[] }[] }[] }
    ).questions.find((x) => x.id === "Q05");
    const codes = (q05?.fields.find((f) => f.key === "tax_currency")?.values ?? []).filter(
      (c) => c !== "other",
    );
    expect(codes.length).toBeGreaterThan(10);
    for (const c of codes) expect(getAsset(`swift:0/iso4217:${c}`).kind).toBe("fiat");
  });
});

describe("lookups", () => {
  it("returns the record with the registry version", () => {
    const a = getAsset(USDC_BASE);
    expect(a).toMatchObject({ symbol: "USDC", decimals: 6, kind: "stablecoin", testnet: false });
    expect(a.peg).toEqual({ currency: "USD", ratio: "1" });
    expect(a.registry_version).toBe(loadRegistry().version);
  });

  it("unknown or malformed ids throw UnknownAssetError (decimals are never guessed)", () => {
    expect(() => getAsset("eip155:8453/erc20:0x0000000000000000000000000000000000000001")).toThrow(
      UnknownAssetError,
    );
    expect(() => getAsset("USDC")).toThrow(UnknownAssetError);
  });

  it("finds USDC on Base by contract address in any case", () => {
    expect(
      findByChainAndAddress("eip155:8453", "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913")?.asset_id,
    ).toBe(USDC_BASE);
    expect(
      findByChainAndAddress("eip155:8453", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")?.asset_id,
    ).toBe(USDC_BASE);
    expect(
      findByChainAndAddress("eip155:84532", "0x036CbD53842c5426634e7929541eC2318f3dCF7e")?.testnet,
    ).toBe(true);
    expect(
      findByChainAndAddress("eip155:1", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    ).toBeUndefined();
    expect(findByChainAndAddress("swift:0", "EUR")).toBeUndefined();
    expect(findByChainAndAddress("nonsense", "x")).toBeUndefined();
  });

  it("Solana mints are matched exactly", () => {
    const sol = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    expect(findByChainAndAddress(sol, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")?.symbol).toBe(
      "USDC",
    );
    expect(
      findByChainAndAddress(sol, "ePjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    ).toBeUndefined();
  });
});

describe("checkRegistry rejects bad files", () => {
  const base = () => raw();
  const first = (r: Record<string, unknown>) =>
    (r["assets"] as Record<string, unknown>[])[0] as Record<string, unknown>;
  const paths = (r: unknown) =>
    checkRegistry(r)
      .issues.map((i) => `${i.path}: ${i.message}`)
      .join("\n");

  it.each([
    [
      "non-canonical id",
      (a: Record<string, unknown>) => {
        a["asset_id"] = String(a["asset_id"])
          .toUpperCase()
          .replace("EIP155", "eip155")
          .replace("ERC20", "erc20")
          .replace("0X", "0x");
      },
      "canonical form",
    ],
    [
      "decimals out of range",
      (a: Record<string, unknown>) => {
        a["decimals"] = 37;
      },
      "0 to 36",
    ],
    [
      "fractional decimals",
      (a: Record<string, unknown>) => {
        a["decimals"] = 6.5;
      },
      "0 to 36",
    ],
    [
      "stablecoin without peg",
      (a: Record<string, unknown>) => {
        a["peg"] = null;
      },
      "needs peg",
    ],
    [
      "no sources",
      (a: Record<string, unknown>) => {
        a["sources"] = [];
      },
      "at least one source",
    ],
    [
      "wrong chain",
      (a: Record<string, unknown>) => {
        a["chain_id"] = "eip155:1";
      },
      "chain of asset_id",
    ],
    [
      "bad kind",
      (a: Record<string, unknown>) => {
        a["kind"] = "fiat";
      },
      "fiat if and only if",
    ],
  ])("%s", (_l, mutate, msg) => {
    const r = base();
    mutate(first(r));
    expect(paths(r)).toContain(msg);
  });

  it("duplicates and bad version", () => {
    const r = base();
    (r["assets"] as unknown[]).push(first(r));
    r["version"] = "v1";
    const p = paths(r);
    expect(p).toContain("duplicate");
    expect(p).toContain("version");
  });

  it("an AssetRegistry built from another version reports that version", () => {
    const reg = new AssetRegistry({ ...loadRegistry(), version: "2026-11-18.2" });
    expect(reg.getAsset(USDC_BASE).registry_version).toBe("2026-11-18.2");
  });
});
