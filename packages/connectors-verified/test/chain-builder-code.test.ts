// The worker's Builder Code read with Levyrail's own code (ADR-019a §4): the constant is the
// registered code, and `readBuilderCodes` finds it among the service codes of an ERC-8021 Schema 2
// suffix built with `ox` (0.14.67, `Attribution.toDataSuffix`), and nothing that only looks like it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type ChainCall,
  type ChainReadPort,
  type ChainSource,
  LEVYRAIL_BUILDER_CODE,
  checkedCall,
  loadChainSources,
  readBuilderCodes,
} from "../src/chain/index.js";

const TX = `0x${"7a".repeat(31)}01`;
const CALL = "e3ee160e" + "00".repeat(32 * 9);
/** `{ appCode: "seller", walletCode: "cdp", serviceCodes: [...] }`, by `ox`. */
const SUFFIX = {
  levyrail:
    "a361616673656c6c65726177636364706173816b62635f3437646461726c62001f0280218021802180218021802180218021",
  second:
    "a361616673656c6c6572617763636470617382656f746865726b62635f3437646461726c6200250280218021802180218021802180218021",
  capitalI:
    "a361616673656c6c65726177636364706173816b62635f3437646461724962001f0280218021802180218021802180218021",
  upper:
    "a361616673656c6c65726177636364706173816b42435f3437444441524c42001f0280218021802180218021802180218021",
  digitOne:
    "a361616673656c6c65726177636364706173816b62635f3437646461723162001f0280218021802180218021802180218021",
};

const { sources } = loadChainSources({
  LEVYRAIL_CHAIN_RPC_BASE_1: "operator-a|https://rpc-a.example/k",
});
const [SOURCE] = (sources["eip155:8453"] ?? []) as [ChainSource];

const read = async (suffix: string) => {
  const calls: ChainCall[] = [];
  const port: ChainReadPort = (_source, call) => {
    calls.push(call);
    if (checkedCall("evm", call) === null)
      return Promise.resolve({ result: "unavailable", code: "refused" });
    return Promise.resolve({
      result: "ok",
      value: {
        hash: TX,
        from: `0x${"44".repeat(20)}`,
        to: `0x${"83".repeat(20)}`,
        input: `0x${CALL}${suffix}`,
      },
    });
  };
  const r = await readBuilderCodes(port, SOURCE, TX, LEVYRAIL_BUILDER_CODE);
  expect(calls).toEqual([{ method: "eth_getTransactionByHash", params: [TX] }]);
  return r;
};

describe("Levyrail's Builder Code in the worker's read (ADR-019a §4)", () => {
  it("is the code registered on base.dev", () => {
    expect(LEVYRAIL_BUILDER_CODE).toBe("bc_47ddarlb");
  });

  it("is the same value as the SDK's constant (the two copies cannot drift)", () => {
    const sdk = readFileSync(new URL("../../sdk-ts/src/builder-code.ts", import.meta.url), "utf8");
    const found = [...sdk.matchAll(/export const LEVYRAIL_BUILDER_CODE = "([^"]*)";/g)];
    expect(found.map((m) => m[1])).toEqual([LEVYRAIL_BUILDER_CODE]);
  });

  it("is found among the service codes, alone or with another", async () => {
    for (const s of [SUFFIX.levyrail, SUFFIX.second])
      expect(await read(s)).toEqual({
        source: "operator-a",
        read: "ok",
        present: true,
        levyrail_in_s: true,
      });
  });

  it("is not matched by a lookalike or by another case", async () => {
    for (const s of [SUFFIX.capitalI, SUFFIX.digitOne, SUFFIX.upper])
      expect(await read(s)).toEqual({
        source: "operator-a",
        read: "ok",
        present: true,
        levyrail_in_s: false,
      });
  });
});
