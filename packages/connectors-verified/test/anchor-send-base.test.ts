// The write port `anchor_send` on Base (ADR-023 §5.1, §5.3). The signed record is checked against
// viem, an independent implementation of EIP-1559 signing (RFC 6979 signatures are deterministic,
// so the bytes must be equal), and the guard is shown to refuse a transfer, a call, another chain,
// another signer and every non-canonical encoding.
import { keccak_256 } from "@noble/hashes/sha3";
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  type Hex,
  hexToBytes,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  toHex,
  toRlp,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_SEND_EVM_METHODS,
  baseAnchorAddress,
  checkedBaseSendCall,
  isBaseAnchorTransaction,
  signBaseAnchor,
} from "../src/chain/anchor-send-base.js";
import { type ChainCall, callAllowed } from "../src/chain/port.js";

const KEY_HEX = `0x${"11".repeat(32)}` as const;
const KEY = Uint8Array.from({ length: 32 }, () => 0x11);
const OTHER_KEY = Uint8Array.from({ length: 32 }, () => 0x22);
const BASE = "eip155:8453";
const SEPOLIA = "eip155:84532";
const ROOT = "ab".repeat(32);
/** "LRA1" ‖ 20261205 ‖ 16 ‖ root */
const record = (day = 20261205, size = 16, root = ROOT): string =>
  `0x4c524131${day.toString(16).padStart(8, "0")}${size.toString(16).padStart(8, "0")}${root}`;
const FIELDS = {
  network: BASE,
  nonce: 7n,
  maxPriorityFeePerGas: 1_000_000n,
  maxFeePerGas: 50_000_000n,
  gasLimit: 30_000n,
  data: record(),
};
const ADDR = baseAnchorAddress(KEY);
const call = (method: string, ...params: unknown[]): ChainCall => ({ method, params });

describe("signBaseAnchor", () => {
  it("gives the address viem gives for the key", () => {
    expect(ADDR).toBe(privateKeyToAccount(KEY_HEX).address.toLowerCase());
  });

  it("signs the same bytes as viem: value 0, to itself, the record as data", async () => {
    const signed = signBaseAnchor(FIELDS, KEY);
    const viemRaw = await privateKeyToAccount(KEY_HEX).signTransaction({
      type: "eip1559",
      chainId: 8453,
      nonce: 7,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 50_000_000n,
      gas: 30_000n,
      to: ADDR as Hex,
      value: 0n,
      data: record() as Hex,
    });
    expect(signed.raw).toBe(viemRaw);
    expect(signed.hash).toBe(
      `0x${Buffer.from(keccak_256(Buffer.from(viemRaw.slice(2), "hex"))).toString("hex")}`,
    );
    expect(signed.from).toBe(ADDR);
    expect(
      (
        await recoverTransactionAddress({ serializedTransaction: viemRaw as `0x02${string}` })
      ).toLowerCase(),
    ).toBe(ADDR);
    const tx = parseTransaction(signed.raw as Hex);
    expect([tx.chainId, tx.value, tx.to?.toLowerCase(), tx.data]).toEqual([
      8453,
      undefined,
      ADDR,
      record(),
    ]);
  });

  it("signs for Base Sepolia with its chain id", () => {
    expect(
      parseTransaction(signBaseAnchor({ ...FIELDS, network: SEPOLIA }, KEY).raw as Hex).chainId,
    ).toBe(84532);
  });

  it.each([
    ["another network", { network: "eip155:1" }],
    ["an inherited network name", { network: "toString" }],
    ["data that is not a record", { data: "0x" }],
    ["a record with another tag", { data: record().replace("4c524131", "4c524132") }],
    ["a record of a day that does not exist", { data: record(20260230) }],
    ["a record of size 0", { data: record(20261205, 0) }],
    ["upper-case hex", { data: record().toUpperCase().replace("0X", "0x") }],
    ["a negative fee", { maxFeePerGas: -1n }],
    ["a nonce of 2^64", { nonce: 1n << 64n }],
    ["a number, not a bigint", { gasLimit: 30_000 as unknown as bigint }],
  ])("throws for %s", (_name, change) => {
    expect(() => signBaseAnchor({ ...FIELDS, ...change }, KEY)).toThrow(TypeError);
  });
});

describe("isBaseAnchorTransaction", () => {
  const good = signBaseAnchor(FIELDS, KEY).raw;
  /** A transaction viem signs with the anchor key, changed in one field. */
  const viemSigned = (change: Record<string, unknown>, key: Hex = KEY_HEX) =>
    privateKeyToAccount(key).signTransaction({
      type: "eip1559",
      chainId: 8453,
      nonce: 7,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 50_000_000n,
      gas: 30_000n,
      to: ADDR as Hex,
      value: 0n,
      data: record() as Hex,
      ...change,
    });

  it("accepts the anchor key's record to itself on its chain", () => {
    expect(isBaseAnchorTransaction(good, BASE, ADDR)).toBe(true);
  });

  it("cannot send a transfer, to another address or to itself", async () => {
    const other = `0x${"cd".repeat(20)}`;
    expect(isBaseAnchorTransaction(await viemSigned({ to: other, data: "0x" }), BASE, ADDR)).toBe(
      false,
    );
    expect(
      isBaseAnchorTransaction(await viemSigned({ to: other, value: 1n, data: "0x" }), BASE, ADDR),
    ).toBe(false);
    expect(isBaseAnchorTransaction(await viemSigned({ value: 1n }), BASE, ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(await viemSigned({ to: other }), BASE, ADDR)).toBe(false);
  });

  it("refuses a call, an ERC-20 transfer, a contract creation and an access list", async () => {
    const transfer = `0xa9059cbb${"00".repeat(12)}${"cd".repeat(20)}${"00".repeat(31)}01`;
    expect(isBaseAnchorTransaction(await viemSigned({ data: transfer }), BASE, ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(await viemSigned({ to: undefined }), BASE, ADDR)).toBe(false);
    const list = [{ address: ADDR as Hex, storageKeys: [] }];
    expect(isBaseAnchorTransaction(await viemSigned({ accessList: list }), BASE, ADDR)).toBe(false);
  });

  it("refuses another chain, a chain it was not signed for, and another signer", async () => {
    expect(isBaseAnchorTransaction(good, SEPOLIA, ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(await viemSigned({ chainId: 1 }), BASE, ADDR)).toBe(false);
    const other: Hex = `0x${"22".repeat(32)}`;
    expect(isBaseAnchorTransaction(await viemSigned({}, other), BASE, ADDR)).toBe(false);
    // the other key's own record to itself is still not the configured anchor address
    const theirs = signBaseAnchor(FIELDS, OTHER_KEY);
    expect(isBaseAnchorTransaction(theirs.raw, BASE, ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(theirs.raw, BASE, theirs.from)).toBe(true);
  });

  it("refuses a legacy or EIP-2930 transaction of the same record", async () => {
    expect(
      isBaseAnchorTransaction(
        await viemSigned({
          type: "legacy",
          maxFeePerGas: undefined,
          maxPriorityFeePerGas: undefined,
          gasPrice: 1n,
        }),
        BASE,
        ADDR,
      ),
    ).toBe(false);
    expect(
      isBaseAnchorTransaction(
        await viemSigned({
          type: "eip2930",
          maxFeePerGas: undefined,
          maxPriorityFeePerGas: undefined,
          gasPrice: 1n,
          accessList: [],
        }),
        BASE,
        ADDR,
      ),
    ).toBe(false);
  });

  it("refuses the same signed body under another type byte", () => {
    for (const type of ["00", "01", "03", "04", "7e", "c0"])
      expect(isBaseAnchorTransaction(`0x${type}${good.slice(4)}`, BASE, ADDR), type).toBe(false);
  });

  it("refuses a high-s signature of the same transaction, and a changed signature", () => {
    const tx = parseTransaction(good as Hex);
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s = BigInt(tx.s as Hex);
    const high = serializeTransaction(tx, {
      r: tx.r as Hex,
      s: `0x${(N - s).toString(16)}`,
      yParity: 1 - (tx.yParity as number),
    });
    expect(isBaseAnchorTransaction(high, BASE, ADDR)).toBe(false);
    const flipped = serializeTransaction(tx, {
      r: tx.r as Hex,
      s: tx.s as Hex,
      yParity: 1 - (tx.yParity as number),
    });
    expect(isBaseAnchorTransaction(flipped, BASE, ADDR)).toBe(false);
  });

  it("refuses bytes left over, a missing byte, and non-canonical RLP", () => {
    expect(isBaseAnchorTransaction(`${good}00`, BASE, ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(good.slice(0, -2), BASE, ADDR)).toBe(false);
    // the list header in long form with a leading zero length byte
    const header = good.slice(4, 6);
    const body = good.slice(6);
    expect(header.startsWith("f")).toBe(true);
    const n = parseInt(header, 16) - 0xf7;
    const len = body.slice(0, 2 * n);
    const padded = `0x02${(0xf7 + n + 1).toString(16)}00${len}${body.slice(2 * n)}`;
    expect(isBaseAnchorTransaction(padded, BASE, ADDR)).toBe(false);
  });

  // Signed over its own non-canonical bytes with the anchor key: only the canonical-form check can
  // refuse it, since the signature is valid for what is written.
  const signedAs = (change: (fields: Hex[]) => Hex[]): string => {
    const tx = parseTransaction(good as Hex);
    const q = (n: bigint | number | undefined) => (n ? toHex(n) : "0x");
    const fields: Hex[] = change([
      toHex(8453),
      q(tx.nonce),
      q(tx.maxPriorityFeePerGas),
      q(tx.maxFeePerGas),
      q(tx.gas),
      ADDR as Hex,
      "0x",
      record() as Hex,
    ]);
    const unsigned = [...fields, []] as const;
    const digest = keccak_256(hexToBytes(`0x02${toRlp(unsigned).slice(2)}`));
    const sig = secp256k1.sign(digest, KEY, { lowS: true });
    return `0x02${toRlp([...unsigned, q(sig.recovery), toHex(sig.r), toHex(sig.s)]).slice(2)}`;
  };

  it("accepts what it signs in canonical form, and refuses quantities with a leading zero", () => {
    expect(
      isBaseAnchorTransaction(
        signedAs((f) => f),
        BASE,
        ADDR,
      ),
    ).toBe(true);
    const at = (i: number, v: Hex) => (f: Hex[]) => f.map((x, j) => (j === i ? v : x));
    for (const [name, change] of [
      ["nonce 0x0007", at(1, "0x0007")],
      ["value 0x00", at(6, "0x00")],
      ["chain id 0x002105", at(0, "0x002105")],
      ["gas 0x007530", at(4, "0x007530")],
    ] as const)
      expect(isBaseAnchorTransaction(signedAs(change), BASE, ADDR), name).toBe(false);
  });

  it.each([
    ["not hex", "0xzz"],
    ["odd length", "0x2"],
    ["empty", "0x"],
    ["no prefix", good.slice(2)],
    ["upper case", good.toUpperCase().replace("0X", "0x")],
    ["a number", 2 as unknown as string],
  ])("refuses %s", (_name, raw) => {
    expect(isBaseAnchorTransaction(raw, BASE, ADDR)).toBe(false);
  });

  it("refuses an anchor address out of form, and a network that is not an anchoring one", () => {
    expect(isBaseAnchorTransaction(good, BASE, ADDR.toUpperCase())).toBe(false);
    expect(isBaseAnchorTransaction(good, "eip155:1", ADDR)).toBe(false);
    expect(isBaseAnchorTransaction(good, "constructor", ADDR)).toBe(false);
  });
});

describe("checkedBaseSendCall", () => {
  const ok = (c: ChainCall) => checkedBaseSendCall(BASE, ADDR, c);

  it("lists exactly six methods, one of which writes", () => {
    expect(ANCHOR_SEND_EVM_METHODS).toEqual([
      "eth_chainId",
      "eth_getTransactionCount",
      "eth_getBalance",
      "eth_feeHistory",
      "eth_estimateGas",
      "eth_sendRawTransaction",
    ]);
  });

  it("allows each method with exactly the parameters the jobs use, sent as rebuilt", () => {
    const raw = signBaseAnchor(FIELDS, KEY).raw;
    const estimate = { from: ADDR, to: ADDR, value: "0x0", data: record() };
    const cases: [ChainCall, unknown[]][] = [
      [call("eth_chainId"), []],
      [call("eth_getTransactionCount", ADDR, "finalized"), [ADDR, "finalized"]],
      [call("eth_getBalance", ADDR, "latest"), [ADDR, "latest"]],
      [call("eth_feeHistory", "0x5", "latest", [25, 50]), ["0x5", "latest", [25, 50]]],
      [call("eth_estimateGas", estimate), [estimate]],
      [call("eth_sendRawTransaction", raw), [raw]],
    ];
    for (const [given, params] of cases) {
      const sent = ok(given);
      expect(sent, given.method).toEqual({ method: given.method, params });
      expect(sent?.params).not.toBe(given.params);
      expect(Object.isFrozen(sent?.params)).toBe(true);
    }
  });

  it("never reads the nonce at pending or latest, and names only the anchor address", () => {
    for (const c of [
      call("eth_getTransactionCount", ADDR, "pending"),
      call("eth_getTransactionCount", ADDR, "latest"),
      call("eth_getTransactionCount", `0x${"cd".repeat(20)}`, "finalized"),
      call("eth_getBalance", `0x${"cd".repeat(20)}`, "latest"),
      call("eth_getBalance", ADDR.toUpperCase(), "latest"),
      call("eth_getBalance", ADDR),
    ])
      expect(ok(c), JSON.stringify(c.params)).toBeNull();
  });

  it("estimates only the anchor record from the address to itself", () => {
    const base = { from: ADDR, to: ADDR, value: "0x0", data: record() };
    for (const tx of [
      { ...base, to: `0x${"cd".repeat(20)}` },
      { ...base, value: "0x1" },
      { ...base, data: "0x" },
      { ...base, gas: "0x1" },
      { from: ADDR, to: ADDR, value: "0x0" },
    ])
      expect(ok(call("eth_estimateGas", tx)), JSON.stringify(tx)).toBeNull();
  });

  it("bounds the fee history", () => {
    for (const c of [
      call("eth_feeHistory", "0x0", "latest", []),
      call("eth_feeHistory", "0x401", "latest", []),
      call("eth_feeHistory", "0x5", "pending", []),
      call("eth_feeHistory", "0x5", "latest", [101]),
      call("eth_feeHistory", "0x5", "latest", [1.5]),
      call("eth_feeHistory", "0x5", "latest", Array(11).fill(1)),
      call("eth_feeHistory", "0x05", "latest", []),
    ])
      expect(ok(c), JSON.stringify(c.params)).toBeNull();
  });

  it("refuses every other method, writes included", () => {
    for (const method of [
      "eth_sendTransaction",
      "eth_sign",
      "eth_signTransaction",
      "eth_call",
      "eth_getTransactionReceipt",
      "personal_sign",
      "sendTransaction",
      "",
      "__proto__",
    ])
      expect(ok(call(method)), method).toBeNull();
  });

  it("refuses everything for an address out of form or a network that is not an anchoring one", () => {
    expect(checkedBaseSendCall("eip155:1", ADDR, call("eth_chainId"))).toBeNull();
    expect(checkedBaseSendCall(BASE, "0x12", call("eth_chainId"))).toBeNull();
  });

  it("leaves chain_read as it is: it still refuses every write", () => {
    for (const method of ANCHOR_SEND_EVM_METHODS.filter((m) => m !== "eth_chainId"))
      expect(callAllowed("evm", call(method, ADDR, "finalized")), method).toBe(false);
  });
});
