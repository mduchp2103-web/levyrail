// A remote signer's answer (ADR-023a §3): the unsigned request, the signature taken from an answer
// only when its nine unsigned fields are byte for byte the worker's, and the low-s form. Checked
// against viem, an independent implementation of EIP-1559 and EIP-55.
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  type Hex,
  fromRlp,
  getAddress,
  parseTransaction,
  serializeTransaction,
  toRlp,
  type TransactionSerializableEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  baseAnchorAddress,
  baseAnchorWithSignatureOf,
  baseTransactionHash,
  checksumAddress,
  isBaseAnchorTransaction,
  signBaseAnchor,
  unsignedBaseAnchor,
} from "../src/chain/anchor-send-base.js";

const KEY_HEX = `0x${"11".repeat(32)}` as const;
const KEY = Uint8Array.from({ length: 32 }, () => 0x11);
const OTHER_HEX = `0x${"22".repeat(32)}` as const;
const BASE = "eip155:8453";
const ROOT = "ab".repeat(32);
const DATA = `0x4c524131${(20261205).toString(16).padStart(8, "0")}${(16).toString(16).padStart(8, "0")}${ROOT}`; // prettier-ignore
const FIELDS = { network: BASE, nonce: 7n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 50_000_000n, gasLimit: 30_000n, data: DATA }; // prettier-ignore
const ADDR = baseAnchorAddress(KEY);
const N = secp256k1.Point.CURVE().n;
/** The viem transaction of FIELDS, with `over` changed. */
const tx = (
  over: Partial<TransactionSerializableEIP1559> = {},
): TransactionSerializableEIP1559 => ({
  type: "eip1559",
  chainId: 8453,
  nonce: 7,
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: 50_000_000n,
  gas: 30_000n,
  to: ADDR as Hex,
  value: 0n,
  data: DATA as Hex,
  ...over,
});
const signedBy = (key: Hex, over: Partial<TransactionSerializableEIP1559> = {}) =>
  privateKeyToAccount(key).signTransaction(tx(over));

describe("a remote signer's answer (ADR-023a §3)", () => {
  it("the request is the unsigned type-2 transaction viem serialises; the path names the EIP-55 address", () => {
    expect(unsignedBaseAnchor(FIELDS, ADDR)).toBe(serializeTransaction(tx()));
    expect(checksumAddress(ADDR)).toBe(getAddress(ADDR));
    const eip55 = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"; // EIP-55's own example
    expect(checksumAddress(eip55.toLowerCase())).toBe(eip55);
    expect(() => checksumAddress(eip55)).toThrow(TypeError);
    expect(() => unsignedBaseAnchor(FIELDS, eip55)).toThrow(TypeError);
  });

  it("takes only the signature of an answer whose fields are the worker's: the bytes of a local sign", async () => {
    const answer = await signedBy(KEY_HEX);
    const local = signBaseAnchor(FIELDS, KEY);
    const r = baseAnchorWithSignatureOf(FIELDS, ADDR, answer);
    expect(r).toEqual(local);
    expect(r?.hash).toBe(baseTransactionHash(answer));
  });

  it("an answer with any other field, another type or trailing bytes is null", async () => {
    const others: Partial<TransactionSerializableEIP1559>[] = [
      { nonce: 8 },
      { chainId: 84532 },
      { gas: 30_001n },
      { maxFeePerGas: 50_000_001n },
      { maxPriorityFeePerGas: 999_999n },
      { value: 1n },
      { to: getAddress(baseAnchorAddress(Uint8Array.from({ length: 32 }, () => 0x22))) },
      { data: `${DATA.slice(0, -2)}ac` as Hex },
      { accessList: [{ address: ADDR as Hex, storageKeys: [] }] },
    ];
    for (const o of others) expect(baseAnchorWithSignatureOf(FIELDS, ADDR, await signedBy(KEY_HEX, o))).toBeNull(); // prettier-ignore
    const ok = await signedBy(KEY_HEX);
    // one item more, or one fewer, in the list
    const items = fromRlp(`0x${ok.slice(4)}`, "hex") as Hex[];
    expect(baseAnchorWithSignatureOf(FIELDS, ADDR, `0x02${toRlp(items).slice(2)}`)).not.toBeNull();
    expect(baseAnchorWithSignatureOf(FIELDS, ADDR, `0x02${toRlp([...items, "0x01"]).slice(2)}`)).toBeNull(); // prettier-ignore
    expect(baseAnchorWithSignatureOf(FIELDS, ADDR, `0x02${toRlp(items.slice(0, 11)).slice(2)}`)).toBeNull(); // prettier-ignore
    const legacy = await privateKeyToAccount(KEY_HEX).signTransaction({ type: "legacy", chainId: 8453, nonce: 7, gasPrice: 50_000_000n, gas: 30_000n, to: ADDR as Hex, value: 0n, data: DATA as Hex }); // prettier-ignore
    for (const bad of [
      legacy,
      `${ok}00`,
      `0x01${ok.slice(4)}`,
      ok.slice(0, -2),
      "0x",
      "nope",
      `0x${"02".repeat(600)}`,
    ])
      expect(baseAnchorWithSignatureOf(FIELDS, ADDR, bad)).toBeNull();
  });

  it("another key's signature of the same fields is rebuilt, and the send guard then refuses it", async () => {
    const r = baseAnchorWithSignatureOf(FIELDS, ADDR, await signedBy(OTHER_HEX));
    expect(r).not.toBeNull();
    expect(isBaseAnchorTransaction(r?.raw ?? "", BASE, ADDR)).toBe(false);
  });

  it("a high-s signature becomes the low-s one (y flipped): the same bytes as a local sign", async () => {
    const low = parseTransaction((await signedBy(KEY_HEX)) as `0x02${string}`);
    const s = BigInt(low.s ?? "0x0");
    const high = serializeTransaction(tx(), {
      r: low.r ?? "0x0",
      s: `0x${(N - s).toString(16)}`,
      yParity: low.yParity === 0 ? 1 : 0,
    });
    expect(isBaseAnchorTransaction(high, BASE, ADDR)).toBe(false); // the guard wants low s
    const r = baseAnchorWithSignatureOf(FIELDS, ADDR, high);
    expect(r).toEqual(signBaseAnchor(FIELDS, KEY));
    expect(isBaseAnchorTransaction(r?.raw ?? "", BASE, ADDR)).toBe(true);
    // a signature out of range is null
    const sig = (rr: bigint, ss: bigint, y: 0 | 1) =>
      serializeTransaction(tx(), {
        r: `0x${rr.toString(16)}`,
        s: `0x${ss.toString(16)}`,
        yParity: y,
      });
    for (const [rr, ss] of [
      [0n, s],
      [N, s],
      [1n, 0n],
      [1n, N],
    ] as const)
      expect(baseAnchorWithSignatureOf(FIELDS, ADDR, sig(rr, ss, 0))).toBeNull();
    // y = 2 (viem writes only 0 or 1: the byte is set here by hand)
    const one = sig(1n, 1n, 1);
    expect(one.endsWith("c0010101")).toBe(true);
    expect(baseAnchorWithSignatureOf(FIELDS, ADDR, `${one.slice(0, -8)}c0020101`)).toBeNull();
    expect(baseAnchorWithSignatureOf(FIELDS, ADDR, one)).not.toBeNull();
  });
});
