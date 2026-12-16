// The write port `anchor_send` on Solana (ADR-023 §5.1, §5.3). The record is checked against
// `@solana/kit`, an independent implementation of the wire format: kit decodes what is signed here,
// and the guard accepts what kit signs. The guard is shown to refuse a transfer, another signer, a
// second signer, an account on the memo, a versioned message and every non-canonical encoding.
import {
  type Address,
  type Blockhash,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  AccountRole,
} from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_SEND_SOLANA_METHODS,
  COMPUTE_BUDGET_PROGRAM,
  checkedSolanaSendCall,
  isSolanaAnchorTransaction,
  signSolanaAnchor,
  solanaAnchorAddress,
  solanaAnchorSignature,
} from "../src/chain/anchor-send-solana.js";
import { type ChainCall, callAllowed } from "../src/chain/port.js";
import { fromBase58, toBase58 } from "../src/chain/solana-accounts.js";
import { MEMO_PROGRAM } from "../src/chain/solana.js";

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const ADDR = solanaAnchorAddress(SEED);
const BLOCKHASH = toBase58(Uint8Array.from({ length: 32 }, (_, i) => 7 * i + 3));
const ROOT = "ab".repeat(32);
const MEMO = `LRA1:20261205:16:${ROOT}`;
const FIELDS = {
  blockhash: BLOCKHASH,
  memo: MEMO,
  computeUnitLimit: 20_000n,
  computeUnitPrice: 5_000n,
};
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const call = (method: string, ...params: unknown[]): ChainCall => ({ method, params });
const ascii = (s: string) => new TextEncoder().encode(s);
const le = (n: bigint, bytes: number) =>
  Uint8Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));

type Ix = {
  programAddress: Address;
  accounts: { address: Address; role: AccountRole }[];
  data: Uint8Array;
};
const memoIx = (memo = MEMO, accounts: Ix["accounts"] = []): Ix => ({
  programAddress: MEMO_PROGRAM as Address,
  accounts,
  data: ascii(memo),
});
const budgetIx = (kind: number, value: bigint, bytes: number): Ix => ({
  programAddress: COMPUTE_BUDGET_PROGRAM as Address,
  accounts: [],
  data: Uint8Array.of(kind, ...le(value, bytes)),
});
/** What kit signs: a legacy message with these instructions, the seed's key as fee payer. */
const kitSigned = async (ixs: Ix[], seed = SEED, version: "legacy" | 0 = "legacy") => {
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const message = pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: BLOCKHASH as Blockhash, lastValidBlockHeight: 100n },
        m,
      ),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  return getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(message));
};
const decodeKit = (b64: string) => {
  const tx = getTransactionDecoder().decode(Buffer.from(b64, "base64"));
  return { tx, message: getCompiledTransactionMessageDecoder().decode(tx.messageBytes) };
};

describe("signSolanaAnchor", () => {
  it("gives the address kit gives for the seed", async () => {
    expect(ADDR).toBe((await createKeyPairSignerFromPrivateKeyBytes(SEED)).address);
  });

  it("signs a transaction kit decodes as the record: one signer, the memo, the budget", () => {
    const signed = signSolanaAnchor(FIELDS, SEED);
    const { tx, message } = decodeKit(signed.transaction);
    expect(Object.keys(tx.signatures)).toEqual([ADDR]);
    expect(toBase58(tx.signatures[ADDR as Address] as Uint8Array)).toBe(signed.signature);
    if (message.version !== "legacy") throw new Error("a legacy message is expected");
    expect(message.header).toEqual({
      numSignerAccounts: 1,
      numReadonlySignerAccounts: 0,
      numReadonlyNonSignerAccounts: 2,
    });
    expect(message.staticAccounts).toEqual([ADDR, COMPUTE_BUDGET_PROGRAM, MEMO_PROGRAM]);
    expect(message.lifetimeToken).toBe(BLOCKHASH);
    expect(
      message.instructions.map((i) => [
        i.programAddressIndex,
        i.accountIndices ?? [],
        Array.from(i.data ?? []),
      ]),
    ).toEqual([
      [1, [], [2, ...le(20_000n, 4)]],
      [1, [], [3, ...le(5_000n, 8)]],
      [2, [], Array.from(ascii(MEMO))],
    ]);
    expect(signed.from).toBe(ADDR);
  });

  it("gives the same bytes as kit for the same record", async () => {
    const ours = signSolanaAnchor(FIELDS, SEED).transaction;
    const kit = await kitSigned([budgetIx(2, 20_000n, 4), budgetIx(3, 5_000n, 8), memoIx()]);
    expect(ours).toBe(kit);
    expect(signSolanaAnchor({ blockhash: BLOCKHASH, memo: MEMO }, SEED).transaction).toBe(
      await kitSigned([memoIx()]),
    );
  });

  it.each([
    ["a blockhash that is not 32 bytes", { blockhash: "1111" }],
    ["a memo with another tag", { memo: MEMO.replace("LRA1", "LRA2") }],
    ["a memo of a day that does not exist", { memo: MEMO.replace("20261205", "20260230") }],
    ["a memo of size 0", { memo: MEMO.replace(":16:", ":0:") }],
    ["a memo with a leading zero", { memo: MEMO.replace(":16:", ":016:") }],
    ["a memo with upper-case hex", { memo: MEMO.toUpperCase().replace("LRA1", "LRA1") }],
    ["a limit of 0", { computeUnitLimit: 0n }],
    ["a limit of 2^32", { computeUnitLimit: 2n ** 32n }],
    ["a price of 2^64", { computeUnitPrice: 2n ** 64n }],
    ["a number, not a bigint", { computeUnitPrice: 5 as unknown as bigint }],
  ])("throws for %s", (_name, change) => {
    expect(() => signSolanaAnchor({ ...FIELDS, ...change }, SEED)).toThrow(TypeError);
  });
});

describe("isSolanaAnchorTransaction", () => {
  const good = signSolanaAnchor(FIELDS, SEED).transaction;

  it("accepts the record, and kit's record with the instructions in another order", async () => {
    expect(isSolanaAnchorTransaction(good, ADDR)).toBe(true);
    expect(solanaAnchorSignature(good, ADDR)).toBe(signSolanaAnchor(FIELDS, SEED).signature);
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx(), budgetIx(3, 1n, 8)]), ADDR)).toBe(
      true,
    );
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx()]), ADDR)).toBe(true);
  });

  it("cannot send a transfer, beside the memo or alone", async () => {
    const transfer: Ix = {
      programAddress: SYSTEM_PROGRAM as Address,
      accounts: [
        { address: ADDR as Address, role: AccountRole.WRITABLE_SIGNER },
        { address: solanaAnchorAddress(OTHER_SEED) as Address, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, ...le(1_000_000n, 8)),
    };
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx(), transfer]), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(await kitSigned([transfer]), ADDR)).toBe(false);
  });

  it("refuses another signer, a memo with an account, two memos, and another memo", async () => {
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx()], OTHER_SEED), ADDR)).toBe(false);
    const theirs = signSolanaAnchor(FIELDS, OTHER_SEED).transaction;
    expect(isSolanaAnchorTransaction(theirs, ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(theirs, solanaAnchorAddress(OTHER_SEED))).toBe(true);
    const withAccount = memoIx(MEMO, [
      { address: ADDR as Address, role: AccountRole.READONLY_SIGNER },
    ]);
    expect(isSolanaAnchorTransaction(await kitSigned([withAccount]), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx(), memoIx()]), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx("hello")]), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(await kitSigned([budgetIx(3, 1n, 8)]), ADDR)).toBe(false);
  });

  it("refuses two limits, two prices, and another compute-budget instruction", async () => {
    for (const ixs of [
      [budgetIx(2, 1n, 4), budgetIx(2, 2n, 4), memoIx()],
      [budgetIx(3, 1n, 8), budgetIx(3, 2n, 8), memoIx()],
      [budgetIx(1, 1n, 4), memoIx()],
      [budgetIx(4, 1n, 4), memoIx()],
      [budgetIx(2, 1n, 8), memoIx()],
    ])
      expect(isSolanaAnchorTransaction(await kitSigned(ixs), ADDR)).toBe(false);
  });

  // Hand-built and signed by the anchor key over exactly what is written, so that each case breaks
  // one rule and only that rule's check can refuse it.
  const pub = (seed: Uint8Array) => fromBase58(solanaAnchorAddress(seed)) as Uint8Array;
  const key = (a: string) => fromBase58(a) as Uint8Array;
  const craft = (o: {
    header?: number[];
    keys?: Uint8Array[];
    ixs?: [number, number[], Uint8Array][];
    tail?: number[];
  }) => {
    const keys = o.keys ?? [pub(SEED), key(MEMO_PROGRAM)];
    const ixs = o.ixs ?? [[keys.length - 1, [], ascii(MEMO)]];
    const message = Uint8Array.from([
      ...(o.header ?? [1, 0, keys.length - 1]),
      keys.length,
      ...keys.flatMap((k) => Array.from(k)),
      ...Array.from(key(BLOCKHASH)),
      ixs.length,
      ...ixs.flatMap(([p, a, d]) => [p, a.length, ...a, d.length, ...Array.from(d)]),
      ...(o.tail ?? []),
    ]);
    return Buffer.from([1, ...ed25519.sign(message, SEED), ...message]).toString("base64");
  };

  it("accepts the hand-built record, and refuses each one-rule change of it", () => {
    expect(isSolanaAnchorTransaction(craft({}), ADDR)).toBe(true);
    const cb = key(COMPUTE_BUDGET_PROGRAM);
    const memo = key(MEMO_PROGRAM);
    const limit = Uint8Array.of(2, 0x20, 0x4e, 0, 0);
    for (const [name, tx] of [
      ["the memo with an account", craft({ ixs: [[1, [0], ascii(MEMO)]] })],
      ["another fee payer, signed by the anchor key", craft({ keys: [pub(OTHER_SEED), memo] })],
      ["a byte after the instructions, signed over", craft({ tail: [0] })],
      [
        "a program key no instruction uses",
        craft({ keys: [pub(SEED), cb, memo], ixs: [[2, [], ascii(MEMO)]] }),
      ],
      [
        "another program in the place of the budget",
        craft({
          keys: [pub(SEED), key(SYSTEM_PROGRAM), memo],
          ixs: [
            [1, [], limit],
            [2, [], ascii(MEMO)],
          ],
        }),
      ],
      ["two required signers", craft({ header: [2, 0, 1] })],
      ["the memo program writable", craft({ header: [1, 0, 0] })],
      ["the payer read-only", craft({ header: [1, 1, 1] })],
      ["an instruction on the payer", craft({ ixs: [[0, [], ascii(MEMO)]] })],
    ] as const)
      expect(isSolanaAnchorTransaction(tx, ADDR), name).toBe(false);
  });

  it("refuses a versioned message of the same record", async () => {
    expect(isSolanaAnchorTransaction(await kitSigned([memoIx()], SEED, 0), ADDR)).toBe(false);
  });

  it("refuses a changed signature, a changed byte, bytes left over and a missing byte", () => {
    const b = Buffer.from(good, "base64");
    const flip = (i: number) => {
      const c = Buffer.from(b);
      c[i] = (c[i] ?? 0) ^ 1;
      return c.toString("base64");
    };
    expect(isSolanaAnchorTransaction(flip(10), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(flip(b.length - 1), ADDR)).toBe(false);
    expect(
      isSolanaAnchorTransaction(Buffer.concat([b, Buffer.of(0)]).toString("base64"), ADDR),
    ).toBe(false);
    expect(isSolanaAnchorTransaction(b.subarray(0, -1).toString("base64"), ADDR)).toBe(false);
  });

  it("refuses a non-canonical length (0x81 0x00 for 1) even when signed over", () => {
    // the signature count written as two bytes: the message, and so the signature, are unchanged
    const b = Buffer.from(good, "base64");
    const padded = Buffer.concat([Buffer.of(0x81, 0x00), b.subarray(1)]);
    expect(isSolanaAnchorTransaction(padded.toString("base64"), ADDR)).toBe(false);
  });

  it.each([
    ["not base64", "!!!!"],
    ["base64 with whitespace", ` ${good}`],
    ["base64 without padding", good.replace(/=+$/, "")],
    ["empty", ""],
    ["a number", 5 as unknown as string],
  ])("refuses %s", (_name, b64) => {
    expect(isSolanaAnchorTransaction(b64, ADDR)).toBe(false);
  });

  it("refuses an anchor address out of form", () => {
    expect(isSolanaAnchorTransaction(good, "0x12")).toBe(false);
    expect(isSolanaAnchorTransaction(good, ADDR.toLowerCase())).toBe(false);
  });
});

describe("checkedSolanaSendCall", () => {
  const ok = (c: ChainCall) => checkedSolanaSendCall(ADDR, c);
  const SEND = { encoding: "base64", skipPreflight: false, maxRetries: 0 };
  const FIN = { commitment: "finalized" };

  it("lists exactly four methods, one of which writes", () => {
    expect(ANCHOR_SEND_SOLANA_METHODS).toEqual([
      "getLatestBlockhash",
      "getBalance",
      "getBlockHeight",
      "sendTransaction",
    ]);
  });

  it("allows each method with exactly the parameters the jobs use, sent as rebuilt", () => {
    const tx = signSolanaAnchor(FIELDS, SEED).transaction;
    const cases: [ChainCall, unknown[]][] = [
      [call("getLatestBlockhash", FIN), [FIN]],
      [call("getBlockHeight", FIN), [FIN]],
      [call("getBalance", ADDR, FIN), [ADDR, FIN]],
      [call("sendTransaction", tx, SEND), [tx, SEND]],
    ];
    for (const [given, params] of cases) {
      const sent = ok(given);
      expect(sent, given.method).toEqual({ method: given.method, params });
      expect(sent?.params).not.toBe(given.params);
      expect(Object.isFrozen(sent?.params)).toBe(true);
      expect(sent?.params.at(-1)).not.toBe(given.params.at(-1));
    }
  });

  it("sends only with preflight on and no resend by the node", () => {
    const tx = signSolanaAnchor(FIELDS, SEED).transaction;
    for (const config of [
      { ...SEND, skipPreflight: true },
      { ...SEND, maxRetries: 1 },
      { encoding: "base64", skipPreflight: false },
      { ...SEND, encoding: "base58" },
      { ...SEND, preflightCommitment: "processed" },
    ])
      expect(ok(call("sendTransaction", tx, config)), JSON.stringify(config)).toBeNull();
    expect(
      ok(call("sendTransaction", signSolanaAnchor(FIELDS, OTHER_SEED).transaction, SEND)),
    ).toBeNull();
  });

  it("reads at finalized only, and the balance of the anchor address only", () => {
    for (const c of [
      call("getLatestBlockhash", { commitment: "confirmed" }),
      call("getLatestBlockhash"),
      call("getBlockHeight", { ...FIN, minContextSlot: 1 }),
      call("getBalance", solanaAnchorAddress(OTHER_SEED), FIN),
      call("getBalance", ADDR),
    ])
      expect(ok(c), `${c.method} ${JSON.stringify(c.params)}`).toBeNull();
  });

  it("refuses every other method, writes included", () => {
    for (const method of [
      "requestAirdrop",
      "simulateTransaction",
      "sendRawTransaction",
      "getTransaction",
      "__proto__",
      "",
    ])
      expect(ok(call(method, FIN)), method).toBeNull();
    expect(checkedSolanaSendCall("0x12", call("getBlockHeight", FIN))).toBeNull();
  });

  it("leaves chain_read as it is: it still refuses every write", () => {
    expect(
      callAllowed(
        "solana",
        call("sendTransaction", signSolanaAnchor(FIELDS, SEED).transaction, SEND),
      ),
    ).toBe(false);
    expect(callAllowed("solana", call("getLatestBlockhash", FIN))).toBe(false);
  });
});
