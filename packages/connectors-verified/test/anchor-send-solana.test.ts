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
  MAX_ANCHOR_COMPUTE_UNITS,
  MAX_ANCHOR_UNIT_PRICE,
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
    expect(
      isSolanaAnchorTransaction(
        await kitSigned([memoIx(), budgetIx(3, 1n, 8), budgetIx(2, 20_000n, 4)]),
        ADDR,
      ),
    ).toBe(true);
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

// Cases from the self-review of PR 4c (fable at 2c6df0ae).
describe("review cases: the guard", () => {
  const good = signSolanaAnchor(FIELDS, SEED).transaction;
  const pub = (seed: Uint8Array) => fromBase58(solanaAnchorAddress(seed)) as Uint8Array;
  const key = (a: string) => fromBase58(a) as Uint8Array;
  /** A legacy message as given, signed by `signer` over exactly its bytes; `sigs` signatures. */
  const craft = (o: {
    keys?: Uint8Array[];
    ixs?: [number, number[], Uint8Array][];
    sigs?: number;
    signer?: Uint8Array;
  }) => {
    const keys = o.keys ?? [pub(SEED), key(MEMO_PROGRAM)];
    const ixs = o.ixs ?? [[keys.length - 1, [], ascii(MEMO)]];
    const message = Uint8Array.from([
      1,
      0,
      keys.length - 1,
      keys.length,
      ...keys.flatMap((k) => Array.from(k)),
      ...Array.from(key(BLOCKHASH)),
      ixs.length,
      ...ixs.flatMap(([p, a, d]) => [p, a.length, ...a, d.length, ...Array.from(d)]),
    ]);
    const sig = Array.from(ed25519.sign(message, o.signer ?? SEED));
    const sigs = o.sigs ?? 1;
    return Buffer.from([
      sigs,
      ...Array.from({ length: sigs }, () => sig).flat(),
      ...message,
    ]).toString("base64");
  };
  const withBudget = (data: Uint8Array) =>
    craft({
      keys: [pub(SEED), key(COMPUTE_BUDGET_PROGRAM), key(MEMO_PROGRAM)],
      ixs: [
        [1, [], data],
        [2, [], ascii(MEMO)],
      ],
    });

  it("refuses an over-long string at once, without throwing (B1)", () => {
    const long = "A".repeat(4_473_908);
    expect(() => isSolanaAnchorTransaction(long, ADDR)).not.toThrow();
    expect(isSolanaAnchorTransaction(long, ADDR)).toBe(false);
    expect(
      checkedSolanaSendCall(
        ADDR,
        call("sendTransaction", long, { encoding: "base64", skipPreflight: false, maxRetries: 0 }),
      ),
    ).toBeNull();
  });

  it("refuses non-canonical base64 that decodes to the same bytes (S3)", () => {
    expect(good.endsWith("=")).toBe(true);
    const at = good.replace(/=+$/, "").length - 1;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const twin = Array.from(alphabet)
      .map((c) => good.slice(0, at) + c + good.slice(at + 1))
      .find((t) => t !== good && Buffer.from(t, "base64").equals(Buffer.from(good, "base64")));
    expect(twin).toBeDefined();
    expect(isSolanaAnchorTransaction(twin ?? "", ADDR)).toBe(false);
  });

  it("bounds the compute-unit limit to 1..MAX_ANCHOR_COMPUTE_UNITS in the guard and when signing (S1)", () => {
    const limit = (n: number) => Uint8Array.of(2, ...le(BigInt(n), 4));
    expect(MAX_ANCHOR_COMPUTE_UNITS).toBe(100_000n);
    expect(isSolanaAnchorTransaction(withBudget(limit(100_000)), ADDR)).toBe(true);
    expect(isSolanaAnchorTransaction(withBudget(limit(1)), ADDR)).toBe(true);
    expect(isSolanaAnchorTransaction(withBudget(limit(0)), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(withBudget(limit(100_001)), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(withBudget(limit(1_400_000)), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(withBudget(limit(0xffffffff)), ADDR)).toBe(false);
    expect(signSolanaAnchor({ ...FIELDS, computeUnitLimit: 100_000n }, SEED).from).toBe(ADDR);
    for (const v of [0n, 100_001n, 1_400_000n])
      expect(() => signSolanaAnchor({ ...FIELDS, computeUnitLimit: v }, SEED), String(v)).toThrow(
        TypeError,
      );
    expect(() =>
      signSolanaAnchor({ ...FIELDS, computeUnitLimit: 20_000 as unknown as bigint }, SEED),
    ).toThrow(TypeError);
  });

  it("refuses a price of another length, a memo with junk after the root, a size of 2^32 and a year before 1970", () => {
    const priced = (data: Uint8Array) =>
      craft({
        keys: [pub(SEED), key(COMPUTE_BUDGET_PROGRAM), key(MEMO_PROGRAM)],
        ixs: [
          [1, [], Uint8Array.of(2, ...le(20_000n, 4))],
          [1, [], data],
          [2, [], ascii(MEMO)],
        ],
      });
    expect(isSolanaAnchorTransaction(priced(Uint8Array.of(3, ...le(5n, 8))), ADDR)).toBe(true);
    expect(isSolanaAnchorTransaction(priced(Uint8Array.of(3, ...le(5n, 9))), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(priced(Uint8Array.of(3, ...le(5n, 7))), ADDR)).toBe(false);
    for (const memo of [`${MEMO}x`, `LRA1:20261205:4294967296:${ROOT}`, `LRA1:19691231:16:${ROOT}`])
      expect(isSolanaAnchorTransaction(craft({ ixs: [[1, [], ascii(memo)]] }), ADDR), memo).toBe(
        false,
      );
    expect(
      isSolanaAnchorTransaction(
        craft({ ixs: [[1, [], ascii(`LRA1:20261205:1048576:${ROOT}`)]] }),
        ADDR,
      ),
    ).toBe(true);
    expect(
      isSolanaAnchorTransaction(craft({ ixs: [[1, [], ascii(`LRA1:19700101:16:${ROOT}`)]] }), ADDR),
    ).toBe(true);
  });

  it("bounds the price to MAX_ANCHOR_UNIT_PRICE, and takes a price only with a limit (C4 S1 on #1558)", () => {
    expect(MAX_ANCHOR_UNIT_PRICE).toBe(1_000_000n);
    const tx = (price: bigint, withLimit = true) =>
      craft({
        keys: [pub(SEED), key(COMPUTE_BUDGET_PROGRAM), key(MEMO_PROGRAM)],
        ixs: withLimit
          ? [
              [1, [], Uint8Array.of(2, ...le(20_000n, 4))],
              [1, [], Uint8Array.of(3, ...le(price, 8))],
              [2, [], ascii(MEMO)],
            ]
          : [
              [1, [], Uint8Array.of(3, ...le(price, 8))],
              [2, [], ascii(MEMO)],
            ],
      });
    expect(isSolanaAnchorTransaction(tx(0n), ADDR)).toBe(true);
    expect(isSolanaAnchorTransaction(tx(1_000_000n), ADDR)).toBe(true);
    expect(isSolanaAnchorTransaction(tx(1_000_001n), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(tx(2n ** 64n - 1n), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(tx(5n, false), ADDR)).toBe(false);
    const signed = signSolanaAnchor({ ...FIELDS, computeUnitPrice: 1_000_000n }, SEED);
    expect(isSolanaAnchorTransaction(signed.transaction, ADDR)).toBe(true);
    for (const p of [1_000_001n, 2n ** 64n - 1n])
      expect(() => signSolanaAnchor({ ...FIELDS, computeUnitPrice: p }, SEED), String(p)).toThrow(
        TypeError,
      );
    expect(() =>
      signSolanaAnchor({ blockhash: FIELDS.blockhash, memo: MEMO, computeUnitPrice: 5n }, SEED),
    ).toThrow(TypeError);
    expect(
      isSolanaAnchorTransaction(
        signSolanaAnchor({ blockhash: FIELDS.blockhash, memo: MEMO }, SEED).transaction,
        ADDR,
      ),
    ).toBe(true);
  });

  it("takes only a tree size of ADR-023: a power of two from 16 to 2^20 (C4 N1 on #1557)", () => {
    for (const size of [16, 32, 1024, 2 ** 20]) {
      const memo = `LRA1:20261205:${String(size)}:${ROOT}`;
      expect(isSolanaAnchorTransaction(craft({ ixs: [[1, [], ascii(memo)]] }), ADDR), memo).toBe(
        true,
      );
      expect(signSolanaAnchor({ ...FIELDS, memo }, SEED).from).toBe(ADDR);
    }
    for (const size of [1, 8, 15, 17, 24, 2 ** 20 + 1, 2 ** 21, 2 ** 32 - 1]) {
      const memo = `LRA1:20261205:${String(size)}:${ROOT}`;
      expect(isSolanaAnchorTransaction(craft({ ixs: [[1, [], ascii(memo)]] }), ADDR), memo).toBe(
        false,
      );
      expect(() => signSolanaAnchor({ ...FIELDS, memo }, SEED), memo).toThrow(TypeError);
    }
  });

  it("refuses two signatures, and an anchor address off the curve without throwing", () => {
    expect(isSolanaAnchorTransaction(craft({ sigs: 2 }), ADDR)).toBe(false);
    expect(isSolanaAnchorTransaction(craft({ sigs: 0 }), ADDR)).toBe(false);
    // a 32-byte value that is not a point: verification throws inside, and the guard refuses
    let off = Uint8Array.from({ length: 32 }, () => 0xff);
    for (let i = 0; i < 256; i++) {
      off = Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? i : 0xee));
      try {
        ed25519.Point.fromHex(off);
      } catch {
        break;
      }
    }
    const offAddr = toBase58(off);
    const tx = craft({ keys: [off, key(MEMO_PROGRAM)] });
    expect(() => isSolanaAnchorTransaction(tx, offAddr)).not.toThrow();
    expect(isSolanaAnchorTransaction(tx, offAddr)).toBe(false);
  });
});

describe("review cases: the signer's key", () => {
  it("takes only a 32-byte seed, and never puts the key in its error (S2)", () => {
    const hexKey = Buffer.from(SEED).toString("hex");
    for (const bad of [hexKey, `${hexKey.slice(0, 62)}Zq`, new Uint8Array(64), undefined]) {
      let msg = "";
      try {
        signSolanaAnchor(FIELDS, bad as unknown as Uint8Array);
      } catch (e) {
        expect(e).toBeInstanceOf(TypeError);
        msg = (e as Error).message;
      }
      expect(msg).toBe("the seed is 32 bytes");
      expect(() => solanaAnchorAddress(bad as unknown as Uint8Array)).toThrow(
        "the seed is 32 bytes",
      );
    }
    expect(() => signSolanaAnchor(null as unknown as typeof FIELDS, SEED)).toThrow(TypeError);
    expect(() => signSolanaAnchor({ ...FIELDS, memo: 1 as unknown as string }, SEED)).toThrow(
      TypeError,
    );
  });
});

describe("review cases: the port's calls", () => {
  const FIN = { commitment: "finalized" };
  const SEND = { encoding: "base64", skipPreflight: false, maxRetries: 0 };
  const tx = signSolanaAnchor(FIELDS, SEED).transaction;
  const ok = (c: unknown) => checkedSolanaSendCall(ADDR, c as ChainCall);

  it("refuses, never throws, on no call, a throwing getter, a Proxy and a huge params array (B2)", () => {
    for (const c of [null, undefined, 1, "x"]) {
      expect(() => ok(c)).not.toThrow();
      expect(ok(c)).toBeNull();
    }
    const getter = {};
    Object.defineProperty(getter, "method", {
      get: () => {
        throw new Error("boom");
      },
    });
    expect(ok(getter)).toBeNull();
    const config = new Proxy(
      { ...SEND },
      {
        ownKeys: () => {
          throw new Error("boom");
        },
      },
    );
    expect(ok(call("sendTransaction", tx, config))).toBeNull();
    const t0 = Date.now();
    expect(ok({ method: "getBlockHeight", params: new Array(50_000_000) })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(checkedSolanaSendCall(1 as unknown as string, call("getBlockHeight", FIN))).toBeNull();
  });

  it("cannot send a transfer through the port itself", async () => {
    const transfer: Ix = {
      programAddress: SYSTEM_PROGRAM as Address,
      accounts: [
        { address: ADDR as Address, role: AccountRole.WRITABLE_SIGNER },
        { address: solanaAnchorAddress(OTHER_SEED) as Address, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, ...le(1_000_000n, 8)),
    };
    expect(ok(call("sendTransaction", await kitSigned([transfer]), SEND))).toBeNull();
    expect(ok(call("sendTransaction", await kitSigned([memoIx(), transfer]), SEND))).toBeNull();
    expect(ok(call("sendTransaction", tx, SEND))).not.toBeNull();
  });

  it("refuses an extra parameter, another commitment for the balance, and a transaction that is not a string", () => {
    for (const c of [
      call("getLatestBlockhash", FIN, "x"),
      call("getBlockHeight", FIN, "x"),
      call("getBalance", ADDR, FIN, "x"),
      call("sendTransaction", tx, SEND, "x"),
      call("getBalance", ADDR, { commitment: "processed" }),
      call("sendTransaction", Buffer.from(tx, "base64"), SEND),
    ])
      expect(ok(c), c.method).toBeNull();
  });

  it("refuses params that are not a plain array, and a config with another prototype, a getter or an array", () => {
    class Params extends Array<unknown> {}
    expect(ok({ method: "getBlockHeight", params: Params.from([FIN]) })).toBeNull();
    expect(
      ok(call("getBlockHeight", Object.assign(Object.create({ x: 1 }) as object, FIN))),
    ).toBeNull();
    const getter = {};
    Object.defineProperty(getter, "commitment", { get: () => "finalized", enumerable: true });
    expect(ok(call("getBlockHeight", getter))).toBeNull();
    expect(ok(call("getBlockHeight", ["finalized"]))).toBeNull();
  });

  it("returns frozen calls, a frozen config and a fresh frozen commitment each time", () => {
    const a = ok(call("getBlockHeight", FIN));
    const b = ok(call("getBlockHeight", FIN));
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a?.params[0])).toBe(true);
    expect(a?.params[0]).not.toBe(b?.params[0]);
    const s = ok(call("sendTransaction", tx, SEND));
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(s?.params[1])).toBe(true);
  });
});
