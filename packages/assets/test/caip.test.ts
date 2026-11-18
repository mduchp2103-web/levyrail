import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CaipError,
  canonicalAccountId,
  canonicalAssetId,
  canonicalChainId,
  fiatAssetId,
  formatAccountId,
  formatAssetId,
  formatChainId,
  isAccountId,
  isAssetId,
  isChainId,
  parseAccountId,
  parseAssetId,
  parseChainId,
} from "../src/index.js";

// Copied verbatim from the official CAIP and namespace documents (read 2026-11-18).
const OFFICIAL = {
  chains: [
    "eip155:1", // CAIP-2
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", // solana/caip2.md mainnet
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", // devnet
    "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z", // testnet
  ],
  accounts: [
    "eip155:1:0x22227a31dd842196a246d8f3b775998560eaa61d", // eip155/caip10.md (lowercase)
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:7S3P4HxJpyyigGzodYwHtCxZyUQe9JiBMHyRWXArAaKv",
    "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:DYw8jCTfwHNRJhhmFcbXvVDTqWMEVFBX6ZKUmG5CNSKK",
  ],
  assets: [
    "eip155:1/erc20:0x6b175474e89094c44da98b954eedeac495271d0f", // eip155/caip19.md DAI
    "eip155:1/erc20:0x8f8221afbb33998d8584a2b05749ba73c37a938a", // REQ
    "eip155:1/slip44:60", // CAIP-20 / CAIP-19 ether
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // solana/caip19.md USDC
    "swift:0/iso4217:EUR", // swift/caip19.md
    "swift:0/iso4217:USD",
    "swift:0/iso4217:ARS",
  ],
};

describe("official examples round-trip", () => {
  it.each(OFFICIAL.chains)("chain %s", (s) => {
    expect(formatChainId(parseChainId(s))).toBe(s);
    expect(isChainId(s)).toBe(true);
  });
  it.each(OFFICIAL.accounts)("account %s", (s) => {
    expect(formatAccountId(parseAccountId(s))).toBe(s);
    expect(isAccountId(s)).toBe(true);
  });
  it.each(OFFICIAL.assets)("asset %s", (s) => {
    expect(formatAssetId(parseAssetId(s))).toBe(s);
    expect(isAssetId(s)).toBe(true);
  });
});

describe("canonical form", () => {
  it("EVM addresses in any case map to one lower-case key", () => {
    const checksum = "eip155:1:0x22227A31dd842196A246d8f3b775998560eAa61d"; // eip155/caip10.md
    expect(canonicalAccountId(checksum)).toBe(OFFICIAL.accounts[0]);
    const kitties = "eip155:1/erc20:0x06012c8cf97BEaD5deAe237070F9587f8E7A266d";
    expect(canonicalAssetId(kitties)).toBe(canonicalAssetId(kitties.toLowerCase()));
    const upper = "eip155:1/erc20:0x06012C8CF97BEAD5DEAE237070F9587F8E7A266D";
    expect(canonicalAssetId(upper)).toBe(canonicalAssetId(kitties));
  });

  it("Solana addresses are case-sensitive and stay distinct", () => {
    const a =
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const b =
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:ePjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    expect(canonicalAssetId(a)).not.toBe(canonicalAssetId(b));
  });

  it("fiat ids follow the swift namespace", () => {
    expect(fiatAssetId("PLN")).toBe("swift:0/iso4217:PLN");
    expect(canonicalChainId("swift:0")).toBe("swift:0");
  });
});

describe("invalid identifiers are rejected with a reason", () => {
  it.each([
    ["USDC", "not a CAIP-19"],
    ["cosmos:cosmoshub-3/slip44:118", "not supported"],
    ["eip155:01/slip44:60", "decimal chain id"],
    ["eip155:1/erc20:0x123", "40 hex digits"],
    ["eip155:1/erc721:0x06012c8cf97bead5deae237070f9587f8e7a266d", "not supported on eip155"],
    ["eip155:1/erc721:0x06012c8cf97bead5deae237070f9587f8e7a266d/771769", "token ids"],
    [
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "token, slip44",
    ],
    ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:0OIl", "base58"],
    ["swift:0/iso4217:eur", "three capital letters"],
    ["swift:1/iso4217:EUR", "off-network"],
    ["swift:0/slip44:0", "iso4217"],
  ])("%s", (s, why) => {
    expect(() => parseAssetId(s)).toThrow(CaipError);
    expect(() => parseAssetId(s)).toThrow(why);
    expect(isAssetId(s)).toBe(false);
  });

  it.each([
    ["eip155:1", "not a CAIP-2"],
    ["eip155:1:0xZZ227a31dd842196a246d8f3b775998560eaa61d", "40 hex digits"],
    ["swift:0:ABC", "no CAIP-10"],
    ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:short", "32-44"],
  ])("account %s", (s, why) => {
    expect(() => parseAccountId(s)).toThrow(why);
    expect(isAccountId(s)).toBe(false);
  });
});

describe("property: format(parse(x)) is the canonical form of x", () => {
  const hex = fc.constantFrom(..."0123456789abcdefABCDEF".split(""));
  const evmAddress = fc.array(hex, { minLength: 40, maxLength: 40 }).map((a) => `0x${a.join("")}`);
  const evmChain = fc.bigInt({ min: 0n, max: 10n ** 12n }).map((n) => `eip155:${n.toString()}`);
  const b58 = fc.constantFrom(
    ..."123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".split(""),
  );
  const solAddress = fc.array(b58, { minLength: 32, maxLength: 44 }).map((a) => a.join(""));
  const solChain = fc
    .array(b58, { minLength: 32, maxLength: 32 })
    .map((a) => `solana:${a.join("")}`);
  const asset = fc.oneof(
    fc.tuple(evmChain, evmAddress).map(([c, a]) => `${c}/erc20:${a}`),
    fc.tuple(solChain, solAddress).map(([c, a]) => `${c}/token:${a}`),
    fc.constantFrom("A", "E", "P", "U").map((l) => `swift:0/iso4217:${l}UR`),
  );

  it("assets", () => {
    fc.assert(
      fc.property(asset, (x) => {
        const canon = canonicalAssetId(x);
        expect(formatAssetId(parseAssetId(x))).toBe(canon);
        expect(canonicalAssetId(canon)).toBe(canon);
        if (x.startsWith("eip155:")) expect(canon).toBe(x.toLowerCase());
        else expect(canon).toBe(x);
      }),
    );
  });

  it("accounts", () => {
    const account = fc.oneof(
      fc.tuple(evmChain, evmAddress).map(([c, a]) => `${c}:${a}`),
      fc.tuple(solChain, solAddress).map(([c, a]) => `${c}:${a}`),
    );
    fc.assert(
      fc.property(account, (x) => {
        const canon = canonicalAccountId(x);
        expect(formatAccountId(parseAccountId(x))).toBe(canon);
        expect(canonicalAccountId(canon)).toBe(canon);
      }),
    );
  });
});
