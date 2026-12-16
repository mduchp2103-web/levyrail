// Solana's reader of `chain_payment` (ADR-019a §3, §3a, §5), end to end through `judge`: in-memory
// fakes of the `chain_read` port answer `getGenesisHash` and `getTransaction` (`json` and
// `jsonParsed`) in the shape a Solana node returns them (derived vectors, ADR-019a §5: no network),
// and every judgement's evidence is checked against the contract's `ChainPaymentResult`.
import { ChainPaymentResult } from "@levyrail/contracts/api";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import {
  type Address,
  address,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getProgramDerivedAddress,
  getUtf8Encoder,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainReadPort,
  type ChainSource,
  checkedCall,
  loadChainSources,
} from "../src/chain/port.js";
import { type Approved, type JudgeInput, evidenceOf, judge } from "../src/chain/shared.js";
import { MEMO_PROGRAM, readSolana } from "../src/chain/solana.js";
import {
  ATA_PROGRAM,
  TOKEN_PROGRAM,
  associatedTokenAccount,
  solanaAccounts,
} from "../src/chain/solana-accounts.js";

const NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO_V1 = "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo";

const b58 = getBase58Decoder();
const fromB58 = getBase58Encoder();
const filled = (n: number, size = 32) => b58.decode(new Uint8Array(size).fill(n));
const WALLET = filled(11);
const PAY_TO = filled(12);
const FEE_PAYER = filled(13);
const OTHER = filled(14);
const DELEGATE = filled(15);
const MULTISIG = filled(16);
const TABLE = filled(17);
const OTHER_PROGRAM = filled(18);
/** Token accounts that are not an ATA: one owned by the payee, one by someone else. */
const PAYEE_OTHER = filled(19);
const FOREIGN = filled(20);
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const TX = filled(7, 64);
const sig = (n: number) => filled(n, 64);
const NONCE = `0x${"0f1e2d3c".repeat(8)}`;
const MEMO = NONCE.slice(2);
const SLOT = 330_000_000;
const NONCE_AT = Date.parse("2026-12-18T10:00:00Z");
const SECONDS = NONCE_AT / 1000;
const T = "2026-12-18T10:05:00Z";

/** ATA(owner) as @solana/kit derives it: an independent check of `associatedTokenAccount`. */
const kitAta = async (owner: string, mint = USDC): Promise<string> => {
  const e = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(ATA_PROGRAM),
    seeds: [e.encode(address(owner)), e.encode(address(TOKEN_PROGRAM)), e.encode(address(mint))],
  });
  return pda;
};
const ATA_W = await kitAta(WALLET);
const ATA_P = await kitAta(PAY_TO);
const ATA_X = await kitAta(OTHER);
/** A smart wallet: a program-derived (off-curve) owner, which cannot sign (§3a.4). */
const [SMART] = await getProgramDerivedAddress({
  programAddress: OTHER_PROGRAM as Address,
  seeds: ["wallet"],
});
const ATA_S = await kitAta(SMART);

const approved: Approved = {
  network: NETWORK,
  wallet: WALLET,
  pay_to: PAY_TO,
  asset: USDC,
  amount: "1000000",
  nonce: NONCE,
  nonce_at_ms: NONCE_AT,
};

const { sources: loaded } = loadChainSources({
  LEVYRAIL_CHAIN_RPC_SOLANA_1: "operator-a|https://rpc-a.example/k",
  LEVYRAIL_CHAIN_RPC_SOLANA_2: "operator-b|https://rpc-b.example/k",
});
const SOURCES = loaded[NETWORK] ?? [];
const [SOURCE_A] = SOURCES as [ChainSource, ChainSource];

// ---- Transactions, and the two encodings a Solana node answers with ----

/** One instruction: its `json` form (program, accounts, data) and its `jsonParsed` form. */
interface Ix {
  program: string;
  accounts: string[];
  data: string;
  /** The `parsed` member of `jsonParsed`; absent for an instruction left unparsed. */
  parsed?: unknown;
  name?: string;
  inner?: Ix[];
}
const DATA = "3Bxs4h24hBtQy9rw";
const budget = (): Ix => ({ program: COMPUTE_BUDGET, accounts: [], data: "3DTZbgwsozUF" });

interface TransferSpec {
  from?: string;
  to?: string;
  amount?: unknown;
  mint?: string;
  decimals?: number;
  authority?: string;
  multisig?: string[];
  checked?: boolean;
  program?: string;
  unparsed?: boolean;
}
const transfer = (o: TransferSpec = {}): Ix => {
  const source = o.from ?? ATA_W;
  const destination = o.to ?? ATA_P;
  const amount = o.amount ?? "1000000";
  const mint = o.mint ?? USDC;
  const auth =
    o.multisig === undefined
      ? { authority: o.authority ?? WALLET }
      : { multisigAuthority: MULTISIG, signers: o.multisig };
  const signers = o.multisig === undefined ? [o.authority ?? WALLET] : [MULTISIG, ...o.multisig];
  const checked = o.checked ?? true;
  const decimals = o.decimals ?? 6;
  // the raw data: tag 12 (transferChecked) or 3 (transfer), the u64 amount little-endian, and the
  // decimals byte; an amount a u64 cannot hold is written as 0
  const units =
    typeof amount === "string" && /^[0-9]{1,20}$/.test(amount) && BigInt(amount) < 2n ** 64n
      ? BigInt(amount)
      : 0n;
  const raw = new Uint8Array(checked ? 10 : 9);
  raw[0] = checked ? 12 : 3;
  new DataView(raw.buffer).setBigUint64(1, units, true);
  if (checked) raw[9] = decimals;
  const parsed = checked
    ? {
        type: "transferChecked",
        info: {
          ...auth,
          destination,
          mint,
          source,
          tokenAmount: {
            amount,
            decimals,
            uiAmount: 1,
            uiAmountString: "1",
          },
        },
      }
    : { type: "transfer", info: { ...auth, amount, destination, source } };
  return {
    program: o.program ?? TOKEN_PROGRAM,
    accounts: checked ? [source, mint, destination, ...signers] : [source, destination, ...signers],
    data: b58.decode(raw),
    ...(o.unparsed === true ? {} : { parsed, name: "spl-token" }),
  };
};
const utf8 = getUtf8Encoder();
const memo = (text = MEMO, accounts = [WALLET], program = MEMO_PROGRAM): Ix => ({
  program,
  accounts,
  data: b58.decode(utf8.encode(text)),
  parsed: text,
  name: "spl-memo",
});
/** An x402 `exact` payment with Levyrail's memo: budget, budget, transfer, memo (§3.4). */
const payIxs = (t: Ix = transfer()): Ix[] => [budget(), budget(), t, memo()];

interface Bal {
  account: string;
  owner: string;
  mint?: string;
}
const usual = (): Bal[] => [
  { account: ATA_W, owner: WALLET },
  { account: ATA_P, owner: PAY_TO },
];

interface Spec {
  ixs: Ix[];
  err?: unknown;
  pre?: Bal[];
  post?: Bal[];
  signers?: string[];
  loaded?: { writable: string[]; readonly: string[] };
  slot?: number;
  time?: unknown;
  version?: unknown;
  blockhash?: string;
}
const spec = (ixs: Ix[] = payIxs(), over: Omit<Spec, "ixs"> = {}): Spec => ({ ixs, ...over });

const keysOf = (s: Spec) => {
  const signers = s.signers ?? [FEE_PAYER, WALLET];
  const lo = s.loaded ?? { writable: [], readonly: [] };
  const loadedKeys = [...lo.writable, ...lo.readonly];
  const rest: string[] = [];
  const add = (k: string) => {
    if (!signers.includes(k) && !loadedKeys.includes(k) && !rest.includes(k)) rest.push(k);
  };
  const walk = (ix: Ix) => {
    ix.accounts.forEach(add);
    add(ix.program);
    ix.inner?.forEach(walk);
  };
  s.ixs.forEach(walk);
  for (const b of [...(s.pre ?? usual()), ...(s.post ?? usual())]) add(b.account);
  return { signers, statics: [...signers, ...rest], lo, all: [...signers, ...rest, ...loadedKeys] };
};

/** The `getTransaction` answer in `json` (raw) or `jsonParsed` form. */
const answer = (s: Spec, encoding: "json" | "jsonParsed") => {
  const { signers, statics, lo, all } = keysOf(s);
  const at = (k: string) => all.indexOf(k);
  const rawIx = (ix: Ix, stackHeight: number) => ({
    accounts: ix.accounts.map(at),
    data: ix.data,
    programIdIndex: at(ix.program),
    stackHeight,
  });
  const parsedIx = (ix: Ix, stackHeight: number) =>
    ix.parsed === undefined
      ? { accounts: ix.accounts, data: ix.data, programId: ix.program, stackHeight }
      : { parsed: ix.parsed, program: ix.name, programId: ix.program, stackHeight };
  const ixOf = encoding === "json" ? rawIx : parsedIx;
  const balances = (list: Bal[]) =>
    list.map((b) => ({
      accountIndex: at(b.account),
      mint: b.mint ?? USDC,
      owner: b.owner,
      programId: TOKEN_PROGRAM,
      uiTokenAmount: { amount: "5000000", decimals: 6, uiAmount: 5, uiAmountString: "5" },
    }));
  const err = s.err ?? null;
  const writable = lo.writable.map((_, i) => i);
  const readonly = lo.readonly.map((_, i) => lo.writable.length + i);
  const lookups =
    lo.writable.length + lo.readonly.length > 0
      ? [{ accountKey: TABLE, writableIndexes: writable, readonlyIndexes: readonly }]
      : [];
  return {
    blockTime: s.time ?? SECONDS + 1,
    meta: {
      computeUnitsConsumed: 20_000,
      err,
      fee: 5_000,
      innerInstructions: s.ixs.flatMap((ix, index) =>
        ix.inner === undefined
          ? []
          : [{ index, instructions: ix.inner.map((inner) => ixOf(inner, 2)) }],
      ),
      ...(encoding === "json" ? { loadedAddresses: lo } : {}),
      logMessages: [],
      postBalances: [],
      postTokenBalances: balances(s.post ?? usual()),
      preBalances: [],
      preTokenBalances: balances(s.pre ?? usual()),
      rewards: [],
      status: err === null ? { Ok: null } : { Err: err },
    },
    slot: s.slot ?? SLOT,
    transaction: {
      message: {
        accountKeys:
          encoding === "json"
            ? statics
            : all.map((pubkey, i) => ({
                pubkey,
                signer: i < signers.length,
                source: i < statics.length ? "transaction" : "lookupTable",
                writable: i < 2,
              })),
        // a legacy message has no lookup member, as a node answers it
        ...(s.version === "legacy" ? {} : { addressTableLookups: lookups }),
        ...(encoding === "json"
          ? {
              header: {
                numReadonlySignedAccounts: 0,
                numReadonlyUnsignedAccounts: 2,
                numRequiredSignatures: signers.length,
              },
            }
          : {}),
        instructions: s.ixs.map((ix) => ixOf(ix, 1)),
        recentBlockhash: s.blockhash ?? BLOCKHASH,
      },
      signatures: signers.map((_, i) => (i === 0 ? TX : sig(30 + i))),
    },
    version: s.version ?? 0,
  };
};

/** What one source holds: each read's answer, or a port failure. */
interface World {
  genesis: unknown;
  parsed: unknown;
  raw: unknown;
}
const world = (s: Spec = spec(), over: Partial<World> = {}): World => ({
  genesis: GENESIS,
  parsed: answer(s, "jsonParsed"),
  raw: answer(s, "json"),
  ...over,
});
/** Both reads `null`: the source does not know the transaction. */
const missing = (): World => world(spec(), { parsed: null, raw: null });

const FAIL = Symbol("fail");
const answerOf = (r: unknown): ChainReadAnswer => {
  if (r !== null && typeof r === "object" && "result" in r && "code" in r)
    return r as ChainReadAnswer;
  return { result: "ok", value: r };
};
const unavailable = (code: "refused" | "unreachable" | "unusable"): ChainReadAnswer => ({
  result: "unavailable",
  code,
});

/**
 * A fake of the port over one world per source label. A call that is not exactly, and as frozen
 * as, what `checkedCall` returns is recorded in `violations` and refused; every test asserts the
 * list empty. Recording, not throwing: a throw inside the port could be caught by the reader.
 */
const fakePort = (worlds: Record<string, World>) => {
  const calls: { label: string; call: ChainCall }[] = [];
  const violations: unknown[] = [];
  const port: ChainReadPort = (source, call) => {
    calls.push({ label: source.label, call });
    const checked = checkedCall("solana", call);
    if (
      checked === null ||
      !Object.isFrozen(call) ||
      !Object.isFrozen(call.params) ||
      !isDeepStrictEqual(checked, call)
    ) {
      violations.push(call);
      return Promise.resolve(unavailable("refused"));
    }
    const w = worlds[source.label];
    if (w === undefined) return Promise.resolve(unavailable("refused"));
    const [first, config] = call.params as [unknown, { encoding?: unknown } | undefined];
    const pick = (): unknown => {
      if (call.method === "getGenesisHash") return w.genesis;
      if (first !== TX) return null;
      return config?.encoding === "json" ? w.raw : w.parsed;
    };
    const r = pick();
    if (r === FAIL) return Promise.reject(new Error("transport"));
    return Promise.resolve(answerOf(r));
  };
  return { port, calls, violations };
};

interface Over {
  transaction?: string;
  network_enabled?: boolean;
  approved?: Approved;
  /** `false`: the result after the lift of the fallback (§3a.4). */
  fallback?: boolean;
}

/** Reads both sources, judges, and checks the evidence against the contract. */
const check = async (a: World, b: World = a, over: Over = {}) => {
  const { port, calls, violations } = fakePort({ "operator-a": a, "operator-b": b });
  const ap = over.approved ?? approved;
  const transaction = over.transaction ?? TX;
  const answers = await readSolana(port, SOURCES, ap, transaction);
  expect(violations).toEqual([]);
  const i: JudgeInput = {
    approved: ap,
    accounts: solanaAccounts(ap) ?? { payer: ATA_W, payee: ATA_P },
    transaction,
    network_enabled: over.network_enabled ?? true,
    solana_fallback: over.fallback ?? true,
    answers,
  };
  const j = judge(i);
  const evidence = evidenceOf(i, j, T);
  if (evidence === null) throw new Error("no evidence for a well-formed approval");
  const parsed = ChainPaymentResult.safeParse({
    result_id: "01900000-0000-7000-8000-0000000000b2",
    check: "chain_payment",
    result: j.result,
    checked_at: T,
    evidence,
  });
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  return { j, evidence, answers, calls, outcome: [j.result, j.reason ?? j.failed.join("+")] };
};
const run = async (a: World, b: World = a, over: Over = {}) => (await check(a, b, over)).outcome;
/** The result while the fallback holds, and after the lift (§5: a vector names both). */
const lift = async (a: World, b: World = a) => [
  await run(a, b),
  await run(a, b, { fallback: false }),
];
const held = (after: string[]) => [["unknown", "binding_unconfirmed"], after];

describe("Solana: accounts (ADR-019a §3.3)", () => {
  it("derives ATA(w) and ATA(p) as @solana/kit does, an off-curve owner included", () => {
    expect(associatedTokenAccount(WALLET, USDC)).toBe(ATA_W);
    expect(associatedTokenAccount(PAY_TO, USDC)).toBe(ATA_P);
    expect(associatedTokenAccount(SMART, USDC)).toBe(ATA_S);
    expect(solanaAccounts(approved)).toEqual({ payer: ATA_W, payee: ATA_P });
  });

  it("derives a known mainnet ATA, and nothing for an address out of form", async () => {
    expect(associatedTokenAccount(DEVNET_USDC, USDC)).toBe(await kitAta(DEVNET_USDC));
    expect(associatedTokenAccount("0x1234", USDC)).toBeNull();
    expect(associatedTokenAccount(filled(1, 31), USDC)).toBeNull();
    expect(associatedTokenAccount(filled(1, 33), USDC)).toBeNull();
    expect(solanaAccounts({ ...approved, pay_to: "not-an-address" })).toBeNull();
  });
});

describe("Solana: the recorded kinds of ADR-019a §5, as derived vectors", () => {
  it("passes a signer-listed memo payment after the lift; binding_unconfirmed before", async () => {
    expect(await lift(world())).toEqual(held(["pass", ""]));
    const { evidence, j, answers } = await check(world(), world(), { fallback: false });
    expect(j.terminal).toBe(true);
    expect(answers.map((x) => x.kind)).toEqual(["reading", "reading"]);
    expect(evidence).toMatchObject({
      network: NETWORK,
      transaction: TX,
      block: { number: String(SLOT), hash: null },
      chain_specific: { family: "solana", outer: 2, inner: null, recent_blockhash: BLOCKHASH },
      payer: WALLET,
      payee: PAY_TO,
      asset: USDC,
      amount: "1000000",
      nonce_matched: true,
      final: true,
    });
    expect(JSON.stringify(evidence)).not.toMatch(/https?:|example/);
    const unconfirmed = await check(world());
    expect(unconfirmed.j.terminal).toBe(true);
    expect(unconfirmed.evidence.sources.every((s) => s.reading_sha256 !== null)).toBe(true);
  });

  it("makes three calls per source: genesis, then jsonParsed and json, finalized, v0", async () => {
    const { calls } = await check(world());
    const config = (encoding: string) => ({
      commitment: "finalized",
      encoding,
      maxSupportedTransactionVersion: 0,
    });
    expect(calls.filter((c) => c.label === "operator-a").map((c) => c.call)).toEqual([
      { method: "getGenesisHash", params: [] },
      { method: "getTransaction", params: [TX, config("jsonParsed")] },
      { method: "getTransaction", params: [TX, config("json")] },
    ]);
    expect(calls.filter((c) => c.label === "operator-b")).toHaveLength(3);
  });

  it("fails a bound payment to another payee, or of one unit more (after the lift)", async () => {
    const elsewhere = spec(payIxs(transfer({ to: FOREIGN })), {
      pre: [...usual(), { account: FOREIGN, owner: OTHER }],
      post: [...usual(), { account: FOREIGN, owner: OTHER }],
    });
    expect(await lift(world(elsewhere))).toEqual(held(["fail", "payee"]));
    const { evidence } = await check(world(elsewhere), world(elsewhere), { fallback: false });
    expect(evidence).toMatchObject({ payer: WALLET, payee: OTHER, failed: ["payee"] });
    const more = world(spec(payIxs(transfer({ amount: "1000001" }))));
    expect(await lift(more)).toEqual(held(["fail", "amount"]));
    // a plain `transfer` (no mint named) is read the same way (§3.3)
    const plain = world(spec(payIxs(transfer({ checked: false, amount: "999999" }))));
    expect(await lift(plain)).toEqual(held(["fail", "amount"]));
  });

  it("fails a failed transaction whose memo binds; unbound_transfer without it", async () => {
    const err = { InstructionError: [2, { Custom: 1 }] };
    expect(await lift(world(spec(payIxs(), { err })))).toEqual(
      held(["fail", "failed_transaction"]),
    );
    const { evidence } = await check(world(spec(payIxs(), { err })), undefined, {
      fallback: false,
    });
    expect(evidence).toMatchObject({ nonce_matched: true, payer: null, amount: null });
    const unbound = world(spec([budget(), transfer()], { err }));
    expect(await lift(unbound)).toEqual([
      ["unknown", "unbound_transfer"],
      ["unknown", "unbound_transfer"],
    ]);
  });

  it("does not bind the stock client's random memo or a seller's memo", async () => {
    const stock = world(spec([budget(), transfer(), memo("9f".repeat(16), [])]));
    expect(await run(stock)).toEqual(["unknown", "unbound_transfer"]);
    const seller = world(spec([budget(), transfer(), memo("levyrail:0123456789abcdef", [])]));
    expect(await run(seller)).toEqual(["unknown", "unbound_transfer"]);
    expect(await run(world(spec([budget(), transfer()])))).toEqual(["unknown", "unbound_transfer"]);
  });
});

describe("Solana: the derived cases of ADR-019a §3 and §5", () => {
  it("is sources_disagree when the sources differ (slot, blockhash, hidden refund)", async () => {
    expect(await run(world(), world(spec(payIxs(), { slot: SLOT + 1 })))).toEqual([
      "unknown",
      "sources_disagree",
    ]);
    const other = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
    expect(await run(world(), world(spec(payIxs(), { blockhash: other })))).toEqual([
      "unknown",
      "sources_disagree",
    ]);
    const refund = world(
      spec([...payIxs(), transfer({ from: ATA_P, to: ATA_W, authority: PAY_TO, amount: "1" })]),
    );
    const { outcome, j } = await check(world(), refund);
    expect(outcome).toEqual(["unknown", "sources_disagree"]);
    expect(j.terminal).toBe(false);
  });

  it("is source_unusable for another genesis hash, and reads nothing after it", async () => {
    const { outcome, calls } = await check(world(), world(spec(), { genesis: DEVNET_GENESIS }));
    expect(outcome).toEqual(["unknown", "source_unusable"]);
    expect(calls.filter((c) => c.label === "operator-b").map((c) => c.call.method)).toEqual([
      "getGenesisHash",
    ]);
  });

  it("passes a block 1 second after the draw, and not one 120 seconds before", async () => {
    const early = world(spec(payIxs(), { time: SECONDS - 120 }));
    expect(await lift(early)).toEqual([
      ["unknown", "clock_anomaly"],
      ["unknown", "clock_anomaly"],
    ]);
  });

  it("is not_found on two null answers, re-checked; sources_disagree on one", async () => {
    const none = await check(missing());
    expect(none.outcome).toEqual(["unknown", "not_found"]);
    expect(none.j.terminal).toBe(false);
    expect(await run(world(), missing())).toEqual(["unknown", "sources_disagree"]);
  });

  it("is unsupported_signer for a delegate or a multisig, never fail", async () => {
    const delegate = world(spec(payIxs(transfer({ authority: DELEGATE }))));
    expect(await lift(delegate)).toEqual([
      ["unknown", "unsupported_signer"],
      ["unknown", "unsupported_signer"],
    ]);
    const multisig = world(spec(payIxs(transfer({ multisig: [FEE_PAYER, WALLET] }))));
    expect(await lift(multisig)).toEqual([
      ["unknown", "unsupported_signer"],
      ["unknown", "unsupported_signer"],
    ]);
  });

  it("finds a split payment: the payee and another account from ATA(w)", async () => {
    const legs = [
      budget(),
      transfer({ amount: "900000" }),
      transfer({ to: ATA_X, amount: "100000" }),
      memo(),
    ];
    const both = [...usual(), { account: ATA_X, owner: OTHER }];
    expect(await lift(world(spec(legs, { pre: both, post: both })))).toEqual(
      held(["unknown", "split_payment"]),
    );
  });

  it("finds two bound transfers to ATA(p): multiple_matches", async () => {
    const two = [budget(), transfer({ amount: "500000" }), transfer({ amount: "500000" }), memo()];
    expect(await lift(world(spec(two)))).toEqual(held(["unknown", "multiple_matches"]));
  });

  it("finds a refund from ATA(p) in the transaction", async () => {
    const back = transfer({ from: ATA_P, to: ATA_W, authority: PAY_TO, amount: "1" });
    expect(await lift(world(spec([...payIxs(), back])))).toEqual(
      held(["unknown", "refund_in_transaction"]),
    );
  });

  it("ignores a 'transfer' of Token-2022 or of another program: unbound_transfer", async () => {
    const t22 = world(spec(payIxs(transfer({ program: TOKEN_2022 }))));
    expect(await run(t22)).toEqual(["unknown", "unbound_transfer"]);
    const another: Ix = { program: OTHER_PROGRAM, accounts: [ATA_W, ATA_P, WALLET], data: DATA };
    expect(await run(world(spec(payIxs(another))))).toEqual(["unknown", "unbound_transfer"]);
  });

  it("does not bind a memo before the transfer, two memos, or a memo only inside", async () => {
    const before = [budget(), memo(), transfer()];
    expect(await run(world(spec(before)))).toEqual(["unknown", "unbound_transfer"]);
    expect(await run(world(spec([...payIxs(), memo()])))).toEqual(["unknown", "unbound_transfer"]);
    const inside: Ix = { program: OTHER_PROGRAM, accounts: [], data: DATA, inner: [memo()] };
    expect(await run(world(spec([budget(), transfer(), inside])))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
  });

  it("counts Memo v2 only: a Memo v1 beside it changes nothing", async () => {
    const v1 = memo(MEMO, [WALLET], MEMO_V1);
    expect(await lift(world(spec([...payIxs(), v1])))).toEqual(held(["pass", ""]));
    expect(await run(world(spec([budget(), transfer(), v1])))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
  });

  it("reads a v0 transaction with ATA(p) from a lookup table", async () => {
    const v0 = world(spec(payIxs(), { loaded: { writable: [ATA_P], readonly: [] } }));
    expect(await lift(v0)).toEqual(held(["pass", ""]));
    // loaded writable addresses come before loaded read-only ones
    const two = world(spec(payIxs(), { loaded: { writable: [ATA_P], readonly: [USDC] } }));
    expect(await lift(two)).toEqual(held(["pass", ""]));
    // a legacy transaction is read too
    expect(await lift(world(spec(payIxs(), { version: "legacy" })))).toEqual(held(["pass", ""]));
  });

  it("ignores transfers between other accounts, which need no balance", async () => {
    const strangers = transfer({ from: FOREIGN, to: PAYEE_OTHER, authority: OTHER });
    const s = spec([budget(), strangers, transfer(), memo()]);
    expect(await lift(world(s))).toEqual(held(["pass", ""]));
  });

  it("reads each outer program id from both reads: another one disagrees", async () => {
    // the json read names Memo v2 at index 0, where jsonParsed shows the compute-budget program
    const r = answer(spec(), "json");
    const memoAt = (r.transaction.message.accountKeys as string[]).indexOf(MEMO_PROGRAM);
    r.transaction.message.instructions[0] = {
      accounts: [],
      data: "3DTZbgwsozUF",
      programIdIndex: memoAt,
      stackHeight: 1,
    };
    const { outcome } = await check(world(), world(spec(), { raw: r }));
    expect(outcome).toEqual(["unknown", "source_unusable"]);
  });

  it("reads an inner transfer at its position (outer, inner)", async () => {
    const cpi: Ix = { program: OTHER_PROGRAM, accounts: [], data: DATA, inner: [transfer()] };
    const { outcome, evidence } = await check(
      world(spec([budget(), cpi, memo()])),
      world(spec([budget(), cpi, memo()])),
      { fallback: false },
    );
    expect(outcome).toEqual(["pass", ""]);
    expect(evidence.chain_specific).toEqual({
      family: "solana",
      outer: 1,
      inner: 0,
      recent_blockhash: BLOCKHASH,
    });
  });

  it("is source_unusable for an unparsed Token instruction, outer or inner", async () => {
    expect(await run(world(spec(payIxs(transfer({ unparsed: true })))))).toEqual([
      "unknown",
      "source_unusable",
    ]);
    const hidden: Ix = {
      program: OTHER_PROGRAM,
      accounts: [],
      data: DATA,
      inner: [transfer({ from: ATA_P, to: ATA_W, unparsed: true })],
    };
    expect(await run(world(spec([...payIxs(), hidden])))).toEqual(["unknown", "source_unusable"]);
  });

  it("is unsupported_transaction_version for a newer version; an RPC error unusable", async () => {
    const v1 = world(spec(payIxs(), { version: 1 }));
    const { outcome, j } = await check(v1);
    expect(outcome).toEqual(["unknown", "unsupported_transaction_version"]);
    expect(j.terminal).toBe(true);
    // an RPC error with no code is a source out of form: re-checked, never the terminal reason
    const error = world(spec(), { parsed: unavailable("unusable"), raw: unavailable("unusable") });
    expect(await run(error)).toEqual(["unknown", "source_unusable"]);
  });

  describe("JSON-RPC error -32015 (§3a.6, C4 7753774526)", () => {
    const rpc = (rpc_code: unknown): ChainReadAnswer =>
      ({ result: "unavailable", code: "unusable", rpc_code }) as ChainReadAnswer;
    const newer = (): World => world(spec(), { parsed: rpc(-32015), raw: rpc(-32015) });

    it("is unsupported_transaction_version, terminal, only when both sources answer it", async () => {
      const { outcome, j, answers, calls } = await check(newer(), newer());
      expect(outcome).toEqual(["unknown", "unsupported_transaction_version"]);
      expect(j.terminal).toBe(true);
      expect(answers.map((x) => x.kind)).toEqual(["unsupported_version", "unsupported_version"]);
      // both reads are made: one source's two reads must agree (§3a.3)
      expect(calls.filter((c) => c.call.method === "getTransaction")).toHaveLength(4);
    });

    it("is sources_disagree beside a reading or a not_found, in either order", async () => {
      for (const [a, b] of [
        [newer(), world()],
        [world(), newer()],
        [newer(), missing()],
        [missing(), newer()],
      ] as const)
        expect(await run(a, b)).toEqual(["unknown", "sources_disagree"]);
    });

    it("needs the whole envelope of a newer version's body", async () => {
      // a body out of form is never a result, not even "a newer version"
      const noTime = world(spec(payIxs(), { version: 1, time: 0 }));
      expect(await run(newer(), noTime)).toEqual(["unknown", "source_unusable"]);
    });

    it("agrees with a source that sends a newer version's body instead", async () => {
      const body = world(spec(payIxs(), { version: 1 }));
      for (const [a, b] of [
        [newer(), body],
        [body, newer()],
      ] as const)
        expect(await run(a, b)).toEqual(["unknown", "unsupported_transaction_version"]);
    });

    it("follows the source precedence beside another error", async () => {
      const down = world(spec(), { parsed: unavailable("unreachable") });
      const bad = world(spec(), { parsed: unavailable("unusable") });
      for (const [a, b, reason] of [
        [newer(), down, "source_unreachable"],
        [down, newer(), "source_unreachable"],
        [newer(), bad, "source_unusable"],
        [bad, newer(), "source_unusable"],
      ] as const)
        expect(await run(a, b)).toEqual(["unknown", reason]);
    });

    it("is a source out of form anywhere else, or with another code", async () => {
      const cases: [string, World][] = [
        ["after a jsonParsed answer", world(spec(), { raw: rpc(-32015) })],
        ["before a json answer", world(spec(), { parsed: rpc(-32015) })],
        ["beside a null jsonParsed", world(spec(), { parsed: null, raw: rpc(-32015) })],
        ["beside a null json", world(spec(), { parsed: rpc(-32015), raw: null })],
        [
          "beside a newer version's body",
          world(spec(payIxs(), { version: 1 }), { parsed: rpc(-32015) }),
        ],
        ["to getGenesisHash", world(spec(), { genesis: rpc(-32015) })],
        ["another code", world(spec(), { parsed: rpc(-32009), raw: rpc(-32009) })],
        ["a code as a string", world(spec(), { parsed: rpc("-32015"), raw: rpc("-32015") })],
        ["a code on refused", world(spec(), { parsed: { ...rpc(-32015), code: "refused" } })],
      ];
      for (const [name, w] of cases)
        expect([name, await run(w, w)]).toEqual([name, ["unknown", "source_unusable"]]);
    });
  });

  it("ends a Solana approval of another asset than the listed USDC, reading nothing", async () => {
    for (const ap of [
      { ...approved, asset: DEVNET_USDC },
      { ...approved, asset: OTHER_PROGRAM },
    ]) {
      const { outcome, calls } = await check(world(), world(), { approved: ap });
      expect(outcome).toEqual(["unknown", "unsupported_transaction"]);
      expect(calls).toEqual([]);
    }
  });

  it("does not bind a smart wallet's payment: it cannot sign the memo", async () => {
    const smart = { ...approved, wallet: SMART };
    const cpi: Ix = {
      program: OTHER_PROGRAM,
      accounts: [SMART],
      data: DATA,
      inner: [transfer({ from: ATA_S, authority: SMART })],
    };
    const bal = [
      { account: ATA_S, owner: SMART },
      { account: ATA_P, owner: PAY_TO },
    ];
    const s = spec([budget(), cpi, memo(MEMO, [SMART])], {
      signers: [FEE_PAYER],
      pre: bal,
      post: bal,
    });
    expect(await run(world(s), world(s), { approved: smart })).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
    expect(solanaAccounts(smart)?.payer).toBe(ATA_S);
  });
});

describe("Solana: the cases added by ADR-019a §3a", () => {
  it("does not bind a nonce memo with no account, another, or two accounts", async () => {
    // the wallet as its one signer, but other data: another nonce, `0x`, upper case, a suffix
    for (const text of ["9f".repeat(16), NONCE, MEMO.toUpperCase(), `${MEMO} `, "ab".repeat(32)])
      expect(await run(world(spec([budget(), transfer(), memo(text)])))).toEqual([
        "unknown",
        "unbound_transfer",
      ]);
    for (const accounts of [[], [OTHER], [FEE_PAYER], [WALLET, FEE_PAYER]])
      expect(await run(world(spec([budget(), transfer(), memo(MEMO, accounts)])))).toEqual([
        "unknown",
        "unbound_transfer",
      ]);
  });

  it("does not bind a memo whose wallet is not a signer", async () => {
    const s = spec(payIxs(transfer({ authority: DELEGATE })), { signers: [FEE_PAYER, DELEGATE] });
    expect(await run(world(s))).toEqual(["unknown", "unbound_transfer"]);
  });

  it("does not bind a memo whose wallet or program is a loaded address", async () => {
    const wallet = spec(payIxs(transfer({ authority: FEE_PAYER })), {
      signers: [FEE_PAYER],
      loaded: { writable: [], readonly: [WALLET] },
    });
    expect(await run(world(wallet))).toEqual(["unknown", "unbound_transfer"]);
    const program = spec(payIxs(), { loaded: { writable: [], readonly: [MEMO_PROGRAM] } });
    expect(await run(world(program))).toEqual(["unknown", "unbound_transfer"]);
  });

  it("is unsupported_transaction for a transferChecked of another mint or decimals", async () => {
    for (const t of [transfer({ mint: DEVNET_USDC }), transfer({ decimals: 9 })]) {
      const { outcome, j } = await check(world(spec(payIxs(t))));
      expect(outcome).toEqual(["unknown", "unsupported_transaction"]);
      expect(j.terminal).toBe(true);
    }
  });

  it("is unsupported_transaction for an amount that is not an unsigned integer", async () => {
    for (const amount of ["01000000", "-1", "1e6", "1000000.0", "18446744073709551616", ""])
      expect(await run(world(spec(payIxs(transfer({ amount })))))).toEqual([
        "unknown",
        "unsupported_transaction",
      ]);
    // the largest u64 is read exactly (rule 1)
    const max = "18446744073709551615";
    const { outcome, evidence } = await check(
      world(spec(payIxs(transfer({ amount: max })))),
      undefined,
      { fallback: false },
    );
    expect(outcome).toEqual(["fail", "amount"]);
    expect(evidence.amount).toBe(max);
  });

  it("is unsupported_transaction when an owner disagrees in the token balances", async () => {
    const stolen = [
      { account: ATA_W, owner: OTHER },
      { account: ATA_P, owner: PAY_TO },
    ];
    expect(await run(world(spec(payIxs(), { post: stolen })))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    const mint = [
      { account: ATA_W, owner: WALLET },
      { account: ATA_P, owner: PAY_TO, mint: DEVNET_USDC },
    ];
    expect(await run(world(spec(payIxs(), { pre: mint })))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    // another account whose pre and post owners differ
    const elsewhere = payIxs(transfer({ to: FOREIGN }));
    const s = spec(elsewhere, {
      pre: [...usual(), { account: FOREIGN, owner: OTHER }],
      post: [...usual(), { account: FOREIGN, owner: PAY_TO }],
    });
    expect(await run(world(s))).toEqual(["unknown", "unsupported_transaction"]);
  });

  it("passes a payment to an ATA(p) created in the transaction (post balance only)", async () => {
    const created = spec(payIxs(), { pre: [{ account: ATA_W, owner: WALLET }] });
    expect(await lift(world(created))).toEqual(held(["pass", ""]));
  });

  it("is source_unusable for a listed account with no token balance on either side", async () => {
    const s = spec(payIxs(transfer({ to: FOREIGN })));
    const { outcome, j } = await check(world(s));
    expect(outcome).toEqual(["unknown", "source_unusable"]);
    expect(j.terminal).toBe(false);
  });

  it("is unsupported_transaction when the payee is paid from elsewhere, unbound", async () => {
    const via = [
      budget(),
      transfer({ from: FOREIGN, authority: OTHER }),
      transfer({ to: ATA_X }),
      memo(),
    ];
    const bal = [...usual(), { account: FOREIGN, owner: OTHER }, { account: ATA_X, owner: OTHER }];
    expect(await lift(world(spec(via, { pre: bal, post: bal })))).toEqual([
      ["unknown", "unsupported_transaction"],
      ["unknown", "unsupported_transaction"],
    ]);
  });

  it("is unsupported_destination for another token account of the payee", async () => {
    const bal = [...usual(), { account: PAYEE_OTHER, owner: PAY_TO }];
    const s = spec(payIxs(transfer({ to: PAYEE_OTHER })), { pre: bal, post: bal });
    expect(await lift(world(s))).toEqual([
      ["unknown", "unsupported_destination"],
      ["unknown", "unsupported_destination"],
    ]);
  });

  it("is network_disabled while the switch is off, whatever the chain shows", async () => {
    expect(await run(world(), world(), { network_enabled: false })).toEqual([
      "unknown",
      "network_disabled",
    ]);
  });

  it("is source_unusable when one source's two reads describe different transactions", async () => {
    const other = (s: Spec): World => ({ ...world(), raw: answer(s, "json") });
    const cases: [string, World][] = [
      ["another slot", other(spec(payIxs(), { slot: SLOT + 1 }))],
      ["another blockhash", other(spec(payIxs(), { blockhash: filled(40) }))],
      ["another time", other(spec(payIxs(), { time: SECONDS + 2 }))],
      ["another version", other(spec(payIxs(), { version: "legacy" }))],
      ["one failed", other(spec(payIxs(), { err: { InstructionError: [2, "Custom"] } }))],
      ["another memo text", other(spec([budget(), budget(), transfer(), memo("ab".repeat(32))]))],
      ["another outer program", other(spec([budget(), budget(), transfer(), budget()]))],
      ["one more instruction", other(spec([...payIxs(), budget()]))],
      ["other keys", other(spec(payIxs(), { loaded: { writable: [ATA_P], readonly: [] } }))],
      ["other signatures", other(spec(payIxs(), { signers: [FEE_PAYER, WALLET, DELEGATE] }))],
      [
        "unparsed data that differs",
        other(spec([{ ...budget(), data: "3DTZbgwsozUG" }, budget(), transfer(), memo()])),
      ],
      [
        "a newer version on another slot",
        world(spec(), {
          parsed: answer(spec(payIxs(), { version: 1 }), "jsonParsed"),
          raw: answer(spec(payIxs(), { version: 1, slot: SLOT + 1 }), "json"),
        }),
      ],
      ["only the json read", world(spec(), { parsed: null })],
      ["only the jsonParsed read", world(spec(), { raw: null })],
    ];
    for (const [name, w] of cases)
      expect(await run(world(), w), name).toEqual(["unknown", "source_unusable"]);
  });

  it("fails a failed transaction with a bound memo whose balances are inconsistent", async () => {
    const err = { InstructionError: [2, { Custom: 1 }] };
    const s = spec(payIxs(transfer({ to: FOREIGN, decimals: 9 })), {
      err,
      pre: [{ account: ATA_W, owner: OTHER }],
      post: [],
    });
    expect(await lift(world(s))).toEqual(held(["fail", "failed_transaction"]));
    // the unparsed-Token rule is skipped too (§3a.3)
    const unparsed = spec(payIxs(transfer({ unparsed: true })), { err });
    expect(await lift(world(unparsed))).toEqual(held(["fail", "failed_transaction"]));
  });

  it("keeps an amount out of form as written, so two different ones disagree", async () => {
    const bad = (amount: string) => world(spec(payIxs(transfer({ amount }))));
    expect(await run(bad("1e6"), bad("1e6"))).toEqual(["unknown", "unsupported_transaction"]);
    expect(await run(bad("1e6"), bad("-1"))).toEqual(["unknown", "sources_disagree"]);
  });

  it("does not bind a failed transaction whose memo comes before an unparsed Token instruction", async () => {
    const err = { InstructionError: [2, { Custom: 1 }] };
    // the unparsed instruction could be a transfer from ATA(w): the memo must follow it (§3a.4)
    for (const ixs of [
      [budget(), budget(), memo(), transfer({ unparsed: true })],
      [budget(), transfer(), memo(), transfer({ unparsed: true })],
    ])
      expect(await run(world(spec(ixs, { err })))).toEqual(["unknown", "unbound_transfer"]);
    // under an outer instruction after the memo, as an inner one
    const cpi: Ix = {
      program: OTHER_PROGRAM,
      accounts: [WALLET],
      data: DATA,
      inner: [transfer({ unparsed: true })],
    };
    expect(await run(world(spec([budget(), memo(), cpi], { err })))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
    // before the memo, outer or inner, it does not stop the binding
    for (const ixs of [
      [budget(), transfer({ unparsed: true }), memo()],
      [budget(), cpi, memo()],
    ])
      expect(await lift(world(spec(ixs, { err })))).toEqual(held(["fail", "failed_transaction"]));
  });

  it("is source_unusable for an amount over 100 characters", async () => {
    const long = world(spec(payIxs(transfer({ amount: "1".repeat(101) }))));
    expect(await run(long)).toEqual(["unknown", "source_unusable"]);
  });
});

describe("Solana: the sources' answers", () => {
  it("ends a malformed signature as not_found at once, with nothing read", async () => {
    for (const transaction of [filled(7, 63), filled(7, 65), `0x${"ab".repeat(32)}`, "x"]) {
      const { outcome, calls, j } = await check(world(), world(), { transaction });
      expect(outcome).toEqual(["unknown", "not_found"]);
      expect(j.terminal).toBe(true);
      expect(calls).toEqual([]);
    }
  });

  it("is no_sources with one source only, and reads nothing", async () => {
    const { port, calls, violations } = fakePort({ "operator-a": world() });
    const answers = await readSolana(port, [SOURCE_A], approved, TX);
    expect(calls).toEqual([]);
    expect(violations).toEqual([]);
    expect(
      judge({
        approved,
        accounts: { payer: ATA_W, payee: ATA_P },
        transaction: TX,
        network_enabled: true,
        solana_fallback: true,
        answers,
      }),
    ).toMatchObject({ result: "unknown", reason: "no_sources", terminal: true });
  });

  it("is source_unusable for a source of another network or family, with no call", async () => {
    const devnet = loadChainSources({
      LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1: "operator-a|https://rpc-a.example/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_2: "operator-b|https://rpc-b.example/k",
      LEVYRAIL_CHAIN_RPC_BASE_1: "operator-a|https://rpc-a.example/k",
      LEVYRAIL_CHAIN_RPC_BASE_2: "operator-b|https://rpc-b.example/k",
    }).sources;
    for (const network of ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "eip155:8453"]) {
      const { port, calls, violations } = fakePort({
        "operator-a": world(),
        "operator-b": world(),
      });
      const answers = await readSolana(port, devnet[network] ?? [], approved, TX);
      expect(answers.map((a) => a.kind)).toEqual(["unusable", "unusable"]);
      expect(calls).toEqual([]);
      expect(violations).toEqual([]);
    }
  });

  it("reads nothing for an approval out of form, which judge never passes", async () => {
    // a nonce out of form: Levyrail's error, which no evidence can show (evidenceOf is null)
    const bad = { ...approved, nonce: "0x1234" };
    const { port, calls, violations } = fakePort({ "operator-a": world(), "operator-b": world() });
    const answers = await readSolana(port, SOURCES, bad, TX);
    expect(answers.map((a) => a.kind)).toEqual(["unusable", "unusable"]);
    expect([calls, violations]).toEqual([[], []]);
    const accounts = { payer: ATA_W, payee: ATA_P };
    const input = { approved: bad, accounts, transaction: TX, answers };
    const j = judge({ ...input, network_enabled: true, solana_fallback: true });
    expect(j.result).toBe("unknown");
    const base = { ...approved, wallet: `0x${"1".repeat(40)}` };
    const other = await check(world(), world(), { approved: base });
    expect(other.calls).toEqual([]);
    expect(other.j.result).toBe("unknown");
  });

  it("is source_unreachable when a source does not answer or the transport fails", async () => {
    expect(await run(world(), world(spec(), { raw: unavailable("unreachable") }))).toEqual([
      "unknown",
      "source_unreachable",
    ]);
    expect(await run(world(), world(spec(), { genesis: FAIL }))).toEqual([
      "unknown",
      "source_unreachable",
    ]);
    expect(await run(world(), world(spec(), { parsed: unavailable("refused") }))).toEqual([
      "unknown",
      "source_unusable",
    ]);
  });

  it("refuses each answer out of its form as source_unusable, never a verdict", async () => {
    type Obj = Record<string, unknown>;
    /** The object at a path of a cloned answer (array items by index). */
    const dig = (x: unknown, ...path: (string | number)[]): Obj => {
      let o: unknown = x;
      for (const k of path) o = (o as Obj)[k];
      if (typeof o !== "object" || o === null) throw new Error(`no object at ${path.join(".")}`);
      return o as Obj;
    };
    const items = (x: unknown, ...path: (string | number)[]): unknown[] => {
      const o: unknown = dig(x, ...path);
      if (!Array.isArray(o)) throw new Error(`no list at ${path.join(".")}`);
      return o;
    };
    const msg = (x: Obj) => dig(x, "transaction", "message");
    const meta = (x: Obj) => dig(x, "meta");
    const tokenInfo = (x: Obj) =>
      dig(x, "transaction", "message", "instructions", 2, "parsed", "info");
    const clone = (encoding: "json" | "jsonParsed") =>
      structuredClone(answer(spec(), encoding)) as unknown as Obj;
    const edited = (which: "both" | "json" | "jsonParsed", edit: (x: Obj) => void): World => {
      const p = clone("jsonParsed");
      const r = clone("json");
      if (which !== "json") edit(p);
      if (which !== "jsonParsed") edit(r);
      return world(spec(), { parsed: p, raw: r });
    };
    const both = (edit: (x: Obj) => void) => edited("both", edit);
    const rawOnly = (edit: (x: Obj) => void) => edited("json", edit);
    const parsedOnly = (edit: (x: Obj) => void) => edited("jsonParsed", edit);
    const cases: [string, World][] = [
      ["genesis hash not base58", world(spec(), { genesis: "0OIl" })],
      ["genesis hash a number", world(spec(), { genesis: 1 })],
      [
        "blockTime null",
        both((x) => {
          x.blockTime = null;
        }),
      ],
      [
        "blockTime in milliseconds",
        both((x) => {
          x.blockTime = NONCE_AT;
        }),
      ],
      [
        "blockTime zero",
        both((x) => {
          x.blockTime = 0;
        }),
      ],
      [
        "slot a string",
        both((x) => {
          x.slot = String(SLOT);
        }),
      ],
      [
        "slot negative",
        both((x) => {
          x.slot = -1;
        }),
      ],
      [
        "version unknown",
        both((x) => {
          x.version = "v1";
        }),
      ],
      [
        "meta null",
        both((x) => {
          x.meta = null;
        }),
      ],
      [
        "meta without err",
        both((x) => {
          delete meta(x).err;
        }),
      ],
      [
        "a transaction not an object",
        both((x) => {
          x.transaction = "x";
        }),
      ],
      [
        "another transaction's signature first",
        both((x) => {
          dig(x, "transaction").signatures = [sig(9), sig(31)];
        }),
      ],
      [
        "blockhash not an address",
        both((x) => {
          msg(x).recentBlockhash = "0x00";
        }),
      ],
      [
        "instructions not a list",
        both((x) => {
          msg(x).instructions = {};
        }),
      ],
      [
        "innerInstructions missing",
        both((x) => {
          delete meta(x).innerInstructions;
        }),
      ],
      [
        "token balances not a list",
        both((x) => {
          meta(x).postTokenBalances = null;
        }),
      ],
      [
        "a token balance without its owner",
        both((x) => {
          delete dig(x, "meta", "postTokenBalances", 0).owner;
        }),
      ],
      [
        "a token balance index out of range",
        both((x) => {
          dig(x, "meta", "preTokenBalances", 0).accountIndex = 99;
        }),
      ],
      [
        "two token balances of one account",
        both((x) => {
          const list = items(x, "meta", "preTokenBalances");
          list.push(list[0]);
        }),
      ],
      [
        "a legacy transaction with a lookup",
        both((x) => {
          x.version = "legacy";
          msg(x).addressTableLookups = [
            { accountKey: TABLE, writableIndexes: [0], readonlyIndexes: [] },
          ];
          // the same key list in both reads: only the version is out of form
          if (meta(x).loadedAddresses === undefined)
            items(x, "transaction", "message", "accountKeys").push({
              pubkey: OTHER,
              signer: false,
            });
          else meta(x).loadedAddresses = { writable: [OTHER], readonly: [] };
        }),
      ],
      [
        "two inner groups at one index",
        both((x) => {
          items(x, "meta", "innerInstructions").push(
            { index: 0, instructions: [] },
            { index: 0, instructions: [] },
          );
        }),
      ],
      [
        "header missing",
        rawOnly((x) => {
          delete msg(x).header;
        }),
      ],
      [
        "numRequiredSignatures not the signature count",
        rawOnly((x) => {
          dig(x, "transaction", "message", "header").numRequiredSignatures = 1;
        }),
      ],
      [
        "a program index out of range",
        rawOnly((x) => {
          dig(x, "transaction", "message", "instructions", 3).programIdIndex = 200;
        }),
      ],
      [
        "memo data not base58",
        rawOnly((x) => {
          dig(x, "transaction", "message", "instructions", 3).data = "0OIl";
        }),
      ],
      [
        "loaded addresses without a lookup",
        rawOnly((x) => {
          meta(x).loadedAddresses = { writable: [OTHER], readonly: [] };
        }),
      ],
      [
        "a duplicate key",
        rawOnly((x) => {
          items(x, "transaction", "message", "accountKeys").push(FEE_PAYER);
        }),
      ],
      [
        "an amount as a number",
        parsedOnly((x) => {
          tokenInfo(x).tokenAmount = { amount: 1e6 };
        }),
      ],
      [
        "both authority and multisig",
        parsedOnly((x) => {
          tokenInfo(x).multisigAuthority = OTHER;
        }),
      ],
      [
        "no authority",
        parsedOnly((x) => {
          delete tokenInfo(x).authority;
        }),
      ],
      [
        "a source not an address",
        parsedOnly((x) => {
          tokenInfo(x).source = "ATA";
        }),
      ],
      [
        "a Token instruction with no type",
        parsedOnly((x) => {
          dig(x, "transaction", "message", "instructions", 2).parsed = { info: {} };
        }),
      ],
      [
        "memo text that is not the raw data",
        parsedOnly((x) => {
          dig(x, "transaction", "message", "instructions", 3).parsed = "ab".repeat(32);
        }),
      ],
    ];
    for (const [name, w] of cases)
      expect(await run(world(), w), name).toEqual(["unknown", "source_unusable"]);
  });

  it("orders the outcomes as §3a.5 when one reading meets two", async () => {
    // 7 unsupported_transaction_version before 10 clock_anomaly
    const v1early = world(spec(payIxs(), { version: 1, time: SECONDS - 120 }));
    expect(await run(v1early)).toEqual(["unknown", "unsupported_transaction_version"]);
    // 8 unsupported_transaction before 10 clock_anomaly and 11 unbound_transfer
    const mintEarly = spec([budget(), transfer({ mint: DEVNET_USDC })], { time: SECONDS - 120 });
    expect(await run(world(mintEarly))).toEqual(["unknown", "unsupported_transaction"]);
    // 10 clock_anomaly before 11 unbound_transfer
    const unboundEarly = spec([budget(), transfer()], { time: SECONDS - 120 });
    expect(await run(world(unboundEarly))).toEqual(["unknown", "clock_anomaly"]);
    // 11 unbound_transfer before 12 unsupported_signer
    const unboundDelegate = spec([budget(), transfer({ authority: DELEGATE })]);
    expect(await run(world(unboundDelegate))).toEqual(["unknown", "unbound_transfer"]);
    // 12 unsupported_signer before 13 unsupported_destination
    const bal = [...usual(), { account: PAYEE_OTHER, owner: PAY_TO }];
    const both = spec(payIxs(transfer({ to: PAYEE_OTHER, authority: DELEGATE })), {
      pre: bal,
      post: bal,
    });
    expect(await run(world(both))).toEqual(["unknown", "unsupported_signer"]);
    // 13 unsupported_destination before 14 binding_unconfirmed: covered above (both modes)
    // 14 binding_unconfirmed before 15 refund_in_transaction: covered above (the fallback)
    // 15 refund_in_transaction before 16 split_payment
    const xb = [...usual(), { account: ATA_X, owner: OTHER }];
    const refundSplit = [
      budget(),
      transfer({ amount: "900000" }),
      transfer({ to: ATA_X, amount: "100000" }),
      transfer({ from: ATA_P, to: ATA_W, authority: PAY_TO, amount: "1" }),
      memo(),
    ];
    expect(await run(world(spec(refundSplit, { pre: xb, post: xb })), undefined, {})).toEqual([
      "unknown",
      "binding_unconfirmed",
    ]);
    expect(
      await run(world(spec(refundSplit, { pre: xb, post: xb })), undefined, { fallback: false }),
    ).toEqual(["unknown", "refund_in_transaction"]);
    // 16 split_payment before 17 multiple_matches
    const splitTwo = [
      budget(),
      transfer({ amount: "1" }),
      transfer({ amount: "1" }),
      transfer({ to: ATA_X, amount: "1" }),
      memo(),
    ];
    expect(
      await run(world(spec(splitTwo, { pre: xb, post: xb })), undefined, { fallback: false }),
    ).toEqual(["unknown", "split_payment"]);
    // 17 multiple_matches before 18 fail
    const twoWrong = [budget(), transfer({ amount: "5" }), transfer({ amount: "5" }), memo()];
    expect(await run(world(spec(twoWrong)), undefined, { fallback: false })).toEqual([
      "unknown",
      "multiple_matches",
    ]);
  });
});

describe("Solana: both reads matched in full (ADR-019a §3a.3)", () => {
  type Obj = Record<string, unknown>;
  const at = (x: unknown, ...path: (string | number)[]): Obj => {
    let o: unknown = x;
    for (const k of path) o = (o as Obj)[k];
    if (typeof o !== "object" || o === null) throw new Error(`nothing at ${path.join(".")}`);
    return o as Obj;
  };
  const rows = (x: unknown, ...path: (string | number)[]): unknown[] => {
    const o: unknown = at(x, ...path);
    if (!Array.isArray(o)) throw new Error(`no list at ${path.join(".")}`);
    return o;
  };
  /** Both reads of `s`, each edited, as one source's world. */
  const edit = (s: Spec, parsed: (x: Obj) => void, raw: (x: Obj) => void): World => {
    const p = structuredClone(answer(s, "jsonParsed")) as unknown as Obj;
    const r = structuredClone(answer(s, "json")) as unknown as Obj;
    parsed(p);
    raw(r);
    return world(s, { parsed: p, raw: r });
  };
  const none = () => undefined;
  const unusableBeside = async (w: World) => {
    expect(await run(world(), w)).toEqual(["unknown", "source_unusable"]);
  };

  it("is source_unusable for a parsed key list in another order, program ids alike", async () => {
    const swapped = edit(
      spec(),
      (x) => {
        const keys = rows(x, "transaction", "message", "accountKeys") as Obj[];
        const i = keys.findIndex((k) => k.pubkey === ATA_W);
        const j = keys.findIndex((k) => k.pubkey === ATA_P);
        [keys[i], keys[j]] = [keys[j] as Obj, keys[i] as Obj];
      },
      none,
    );
    await unusableBeside(swapped);
  });

  it("is source_unusable for fewer loaded addresses than the lookups name", async () => {
    const s = spec(payIxs(), { loaded: { writable: [ATA_P], readonly: [] } });
    const more = (x: Obj) => {
      at(x, "transaction", "message", "addressTableLookups", 0).writableIndexes = [0, 1];
    };
    // the same in both reads: the key lists still agree
    await unusableBeside(edit(s, more, more));
  });

  it("is source_unusable for a key listed twice, in both reads alike", async () => {
    const twiceStatic = edit(
      spec(),
      (x) => {
        rows(x, "transaction", "message", "accountKeys").push({
          pubkey: FEE_PAYER,
          signer: false,
          source: "transaction",
          writable: false,
        });
      },
      (x) => {
        rows(x, "transaction", "message", "accountKeys").push(FEE_PAYER);
      },
    );
    await unusableBeside(twiceStatic);
    // a loaded address that repeats a static key
    const s = spec(payIxs(), { loaded: { writable: [], readonly: [OTHER] } });
    const twiceLoaded = edit(
      s,
      (x) => {
        const keys = rows(x, "transaction", "message", "accountKeys") as Obj[];
        (keys[keys.length - 1] as Obj).pubkey = FEE_PAYER;
      },
      (x) => {
        at(x, "meta").loadedAddresses = { writable: [], readonly: [FEE_PAYER] };
      },
    );
    await unusableBeside(twiceLoaded);
  });

  it("ties a parsed Token transfer to the raw accounts and data", async () => {
    const info = (x: Obj) => at(x, "transaction", "message", "instructions", 2, "parsed", "info");
    const parsedOnly = (f: (x: Obj) => void) => edit(spec(), f, none);
    const cases: [string, World][] = [
      [
        "another amount",
        parsedOnly((x) => {
          at(info(x), "tokenAmount").amount = "999999";
        }),
      ],
      [
        "other decimals",
        parsedOnly((x) => {
          at(info(x), "tokenAmount").decimals = 9;
        }),
      ],
      [
        "another destination",
        parsedOnly((x) => {
          info(x).destination = ATA_X;
        }),
      ],
      [
        "another mint",
        parsedOnly((x) => {
          info(x).mint = DEVNET_USDC;
        }),
      ],
      [
        "another authority",
        parsedOnly((x) => {
          info(x).authority = DELEGATE;
        }),
      ],
      [
        // tag 13 (approveChecked) with the same amount and decimals: only the tag differs
        "another tag",
        edit(spec(), none, (x) => {
          const ix = at(x, "transaction", "message", "instructions", 2);
          const bytes = fromB58.encode(ix.data as string);
          ix.data = b58.decode(Uint8Array.from([13, ...bytes.slice(1)]));
        }),
      ],
      [
        // the classic program ignores a trailing byte; a reading refuses it (fail closed)
        "one trailing byte",
        edit(spec(), none, (x) => {
          const ix = at(x, "transaction", "message", "instructions", 2);
          ix.data = b58.decode(Uint8Array.from([...fromB58.encode(ix.data as string), 0]));
        }),
      ],
      [
        "the raw data of a plain transfer",
        edit(spec(), none, (x) => {
          at(x, "transaction", "message", "instructions", 2).data = transfer({
            checked: false,
          }).data;
        }),
      ],
    ];
    for (const [name, w] of cases)
      expect(await run(world(), w), name).toEqual(["unknown", "source_unusable"]);
    // a plain transfer and a multisig are tied too
    const plain = spec(payIxs(transfer({ checked: false })));
    const plainAmount = edit(
      plain,
      (x) => {
        info(x).amount = "999999";
      },
      none,
    );
    expect(await run(world(plain), plainAmount)).toEqual(["unknown", "source_unusable"]);
    const multi = spec(payIxs(transfer({ multisig: [WALLET, OTHER] })));
    expect(await run(world(multi))).toEqual(["unknown", "unsupported_signer"]);
    const signer = edit(
      multi,
      (x) => {
        info(x).signers = [WALLET, DELEGATE];
      },
      none,
    );
    expect(await run(world(multi), signer)).toEqual(["unknown", "source_unusable"]);
  });

  it("reads an inner instruction with up to 10 KiB of data", async () => {
    // an Anchor-style event: a program calling itself with 2 kB of data, beside the payment
    const event = (size: number): Ix => ({
      program: OTHER_PROGRAM,
      accounts: [],
      data: b58.decode(new Uint8Array(size).fill(0xab)),
    });
    const cpi = (size: number): Ix => ({ ...event(1), inner: [event(size)] });
    expect(await lift(world(spec([...payIxs(), cpi(2_048)])))).toEqual(held(["pass", ""]));
    expect(await lift(world(spec([...payIxs(), cpi(10_240)])))).toEqual(held(["pass", ""]));
    // past the bound: out of form
    expect(await run(world(spec([...payIxs(), cpi(10_300)])))).toEqual([
      "unknown",
      "source_unusable",
    ]);
  });

  it("compares the inner instructions of both reads", async () => {
    const cpi: Ix = { program: OTHER_PROGRAM, accounts: [], data: DATA, inner: [transfer()] };
    const s = spec([budget(), cpi, memo()]);
    expect(await lift(world(s))).toEqual(held(["pass", ""]));
    const cases: [string, World][] = [
      [
        "no inner group in the json read",
        edit(s, none, (x) => {
          at(x, "meta").innerInstructions = [];
        }),
      ],
      [
        "no inner group in the jsonParsed read",
        edit(
          s,
          (x) => {
            at(x, "meta").innerInstructions = [];
          },
          none,
        ),
      ],
      [
        "another inner program",
        edit(s, none, (x) => {
          const keys = rows(x, "transaction", "message", "accountKeys");
          at(x, "meta", "innerInstructions", 0, "instructions", 0).programIdIndex =
            keys.indexOf(COMPUTE_BUDGET);
        }),
      ],
      [
        "one more inner instruction",
        edit(s, none, (x) => {
          rows(x, "meta", "innerInstructions", 0, "instructions").push({
            accounts: [],
            data: DATA,
            programIdIndex: 0,
            stackHeight: 2,
          });
        }),
      ],
      [
        "an inner amount that is not the raw one",
        edit(
          s,
          (x) => {
            const ix = at(x, "meta", "innerInstructions", 0, "instructions", 0);
            at(ix, "parsed", "info", "tokenAmount").amount = "1";
          },
          none,
        ),
      ],
    ];
    for (const [name, w] of cases)
      expect(await run(world(s), w), name).toEqual(["unknown", "source_unusable"]);
  });
});

describe("Solana: Token instructions that are not transfers (ADR-019a §3a.3)", () => {
  /** The SPL Token tags (first data byte), written out here to pin the reader's list. */
  const TAGS: Record<string, number> = {
    initializeMint: 0,
    initializeAccount: 1,
    initializeMultisig: 2,
    approve: 4,
    revoke: 5,
    setAuthority: 6,
    mintTo: 7,
    burn: 8,
    closeAccount: 9,
    freezeAccount: 10,
    thawAccount: 11,
    approveChecked: 13,
    mintToChecked: 14,
    burnChecked: 15,
    initializeAccount2: 16,
    syncNative: 17,
    initializeAccount3: 18,
    initializeMultisig2: 19,
    initializeMint2: 20,
    getAccountDataSize: 21,
    initializeImmutableOwner: 22,
    amountToUiAmount: 23,
    uiAmountToAmount: 24,
  };
  /** The types read as moving nothing; every other one is unparsed. */
  const NO_MOVE = [
    "initializeMint",
    "initializeMint2",
    "initializeAccount",
    "initializeAccount2",
    "initializeAccount3",
    "initializeMultisig",
    "initializeMultisig2",
    "initializeImmutableOwner",
    "revoke",
    "freezeAccount",
    "thawAccount",
    "getAccountDataSize",
    "amountToUiAmount",
    "uiAmountToAmount",
  ];
  const tagData = (tag: number) => b58.decode(Uint8Array.from([tag, 1, 0, 0, 0, 0, 0, 0, 0]));
  const tokenIx = (type: string, accounts: string[], info: unknown, tag = TAGS[type]): Ix => ({
    program: TOKEN_PROGRAM,
    accounts,
    data: tag === undefined ? DATA : tagData(tag),
    parsed: { type, info },
    name: "spl-token",
  });
  const revoke = tokenIx("revoke", [ATA_W, WALLET], { owner: WALLET, source: ATA_W });
  const burn = tokenIx("burn", [ATA_W, USDC, WALLET], {
    account: ATA_W,
    amount: "1",
    authority: WALLET,
    mint: USDC,
  });
  const unknownType = tokenIx("moveEverything", [ATA_W], { account: ATA_W });
  const moving = [
    burn,
    unknownType,
    ...[
      "approve",
      "approveChecked",
      "setAuthority",
      "mintTo",
      "mintToChecked",
      "burnChecked",
      "closeAccount",
      "syncNative",
    ].map((type) => tokenIx(type, [ATA_W], { account: ATA_W })),
  ];

  it("reads a type known to move no tokens as no transfer, outer or inner", async () => {
    expect(await lift(world(spec([...payIxs(), revoke])))).toEqual(held(["pass", ""]));
    // the inner instructions of creating ATA(p) in the transaction
    const create: Ix = {
      program: ATA_PROGRAM,
      accounts: [FEE_PAYER, ATA_P, PAY_TO, USDC],
      data: "2",
      inner: [
        tokenIx("getAccountDataSize", [USDC], { extensionTypes: [], mint: USDC }),
        tokenIx("initializeImmutableOwner", [ATA_P], { account: ATA_P }),
        tokenIx("initializeAccount3", [ATA_P, USDC], { account: ATA_P, mint: USDC, owner: PAY_TO }),
      ],
    };
    const s = spec([budget(), create, transfer(), memo()], {
      pre: [{ account: ATA_W, owner: WALLET }],
    });
    expect(await lift(world(s))).toEqual(held(["pass", ""]));
  });

  it("reads each type of the list as moving nothing, and no other", async () => {
    for (const type of NO_MOVE) {
      const ix = tokenIx(type, [ATA_W], { account: ATA_W });
      expect(await run(world(spec([...payIxs(), ix]))), type).toEqual([
        "unknown",
        "binding_unconfirmed",
      ]);
    }
    for (const type of Object.keys(TAGS).filter((t) => !NO_MOVE.includes(t))) {
      const ix = tokenIx(type, [ATA_W], { account: ATA_W });
      expect(await run(world(spec([...payIxs(), ix]))), type).toEqual([
        "unknown",
        "source_unusable",
      ]);
    }
  });

  it("refuses a type read as moving nothing over another type's raw tag", async () => {
    // tag 12 is transferChecked: a parse that names another type hides a transfer
    for (const type of ["revoke", "approveChecked"]) {
      const ix = tokenIx(type, [ATA_W], { account: ATA_W }, 12);
      expect(await run(world(spec([...payIxs(), ix]))), type).toEqual([
        "unknown",
        "source_unusable",
      ]);
    }
  });

  it("is source_unusable for any other type in a succeeded transaction", async () => {
    for (const ix of moving) {
      expect(await run(world(spec([...payIxs(), ix])))).toEqual(["unknown", "source_unusable"]);
      const cpi: Ix = { program: OTHER_PROGRAM, accounts: [], data: DATA, inner: [ix] };
      expect(await run(world(spec([...payIxs(), cpi])))).toEqual(["unknown", "source_unusable"]);
    }
  });

  it("reads it as unparsed in a failed transaction: the memo must follow it", async () => {
    const err = { InstructionError: [2, { Custom: 1 }] };
    for (const ix of moving) {
      expect(await run(world(spec([...payIxs(), ix], { err })))).toEqual([
        "unknown",
        "unbound_transfer",
      ]);
      expect(await lift(world(spec([budget(), ix, transfer(), memo()], { err })))).toEqual(
        held(["fail", "failed_transaction"]),
      );
    }
  });
});

describe("Solana: inputs out of form never throw", () => {
  it("answers every source unusable for an approval or a source out of form", async () => {
    const { port, calls } = fakePort({ "operator-a": world(), "operator-b": world() });
    const network = { ...approved, network: null } as unknown as Approved;
    expect((await readSolana(port, SOURCES, network, TX)).map((a) => a.kind)).toEqual([
      "unusable",
      "unusable",
    ]);
    const nothing = null as unknown as Approved;
    expect((await readSolana(port, SOURCES, nothing, TX)).map((a) => a.kind)).toEqual([
      "unusable",
      "unusable",
    ]);
    expect(await readSolana(port, null as unknown as ChainSource[], approved, TX)).toEqual([]);
    expect(calls).toEqual([]);
    // a null source is unusable with an empty label; the other one is still read
    const withNull = [null, SOURCE_A] as unknown as ChainSource[];
    expect(await readSolana(port, withNull, approved, TX)).toMatchObject([
      { label: "", kind: "unusable" },
      { label: "operator-a", kind: "reading" },
    ]);
  });

  it("reads only a field the answer holds itself, never an inherited one", async () => {
    // `meta.err` only on the prototype: a source out of form, not a success
    const p = structuredClone(answer(spec(), "jsonParsed")) as unknown as Record<string, unknown>;
    const r = structuredClone(answer(spec(), "json")) as unknown as Record<string, unknown>;
    for (const x of [p, r]) {
      const meta = x.meta as Record<string, unknown>;
      delete meta.err;
      Object.setPrototypeOf(meta, { err: null });
    }
    expect(await run(world(), world(spec(), { parsed: p, raw: r }))).toEqual([
      "unknown",
      "source_unusable",
    ]);
    // own `__proto__` and `constructor` members, as JSON.parse makes them, change nothing
    const odd = (x: unknown): unknown => {
      const text = JSON.stringify(x).replace(
        '"meta":{',
        '"meta":{"__proto__":{"err":{"x":1}},"constructor":{"err":1},',
      );
      return JSON.parse(text) as unknown;
    };
    const w = world(spec(), {
      parsed: odd(answer(spec(), "jsonParsed")),
      raw: odd(answer(spec(), "json")),
    });
    expect(Object.hasOwn((w.raw as { meta: object }).meta, "__proto__")).toBe(true);
    expect(await lift(w)).toEqual(held(["pass", ""]));
  });
});

describe("Solana: recorded mainnet answers (shape)", () => {
  type Obj = Record<string, unknown>;
  const fixture = (name: string): Obj => {
    const url = new URL(`./fixtures/solana/${name}`, import.meta.url);
    const rpc = JSON.parse(readFileSync(url, "utf8")) as { result: Obj };
    return rpc.result;
  };
  const recorded = (name: string) => ({
    parsed: fixture(`${name}.parsed.json`),
    raw: fixture(`${name}.raw.json`),
  });
  const str = expect.any(String) as unknown;
  const num = expect.any(Number) as unknown;
  const arr = expect.any(Array) as unknown;

  /** The members the reader and the generator rely on, in each encoding. */
  const assertShape = (parsed: Obj, raw: Obj, version: "legacy" | 0) => {
    for (const x of [parsed, raw])
      expect(x).toMatchObject({
        slot: num,
        blockTime: num,
        version,
        meta: {
          err: null,
          innerInstructions: arr,
          preTokenBalances: arr,
          postTokenBalances: arr,
        },
        transaction: {
          signatures: arr,
          message: { recentBlockhash: str, instructions: arr },
        },
      });
    const pm = (parsed.transaction as { message: Obj }).message;
    const rm = (raw.transaction as { message: Obj }).message;
    const pmeta = parsed.meta as Obj;
    const rmeta = raw.meta as Obj;
    // jsonParsed: keys as objects, the loaded ones included; no loadedAddresses in meta
    expect(Object.hasOwn(pmeta, "loadedAddresses")).toBe(false);
    for (const k of pm.accountKeys as unknown[])
      expect(k).toMatchObject({ pubkey: str, signer: expect.any(Boolean) as unknown });
    // json: the static keys, a header, and the loaded addresses in meta
    expect(rm.header).toMatchObject({ numRequiredSignatures: num });
    const loaded = rmeta.loadedAddresses as { writable: string[]; readonly: string[] };
    expect(loaded).toMatchObject({ writable: arr, readonly: arr });
    expect((pm.accountKeys as Obj[]).map((k) => k.pubkey)).toEqual([
      ...(rm.accountKeys as string[]),
      ...loaded.writable,
      ...loaded.readonly,
    ]);
    // a legacy message has no lookups; a v0 one lists them
    expect(Object.hasOwn(rm, "addressTableLookups")).toBe(version === 0);
    for (const ix of rm.instructions as unknown[])
      expect(ix).toMatchObject({ programIdIndex: num, accounts: arr, data: str });
    for (const ix of pm.instructions as unknown[]) expect(ix).toMatchObject({ programId: str });
    for (const g of rmeta.innerInstructions as unknown[])
      expect(g).toMatchObject({ index: num, instructions: arr });
    for (const b of [
      ...(pmeta.preTokenBalances as unknown[]),
      ...(pmeta.postTokenBalances as unknown[]),
    ])
      expect(b).toMatchObject({ accountIndex: num, mint: str, owner: str });
  };

  /** One source's answer for the recorded transaction, through a fake port. */
  const readRecorded = async (parsed: Obj, raw: Obj, a: Approved) => {
    const tx = (parsed.transaction as { signatures: string[] }).signatures[0] ?? "";
    const violations: unknown[] = [];
    const port: ChainReadPort = (_source, call) => {
      if (!isDeepStrictEqual(checkedCall("solana", call), call)) violations.push(call);
      const config = call.params[1] as { encoding?: string } | undefined;
      const value =
        call.method === "getGenesisHash"
          ? GENESIS
          : call.params[0] !== tx
            ? null
            : config?.encoding === "json"
              ? raw
              : parsed;
      return Promise.resolve({ result: "ok", value });
    };
    const answers = await readSolana(port, SOURCES, a, tx);
    expect(violations).toEqual([]);
    return answers;
  };
  const approvedFor = (wallet: string, payTo: string, amount: string): Approved => ({
    ...approved,
    wallet,
    pay_to: payTo,
    amount,
  });

  it("reads a recorded v0 USDC transferChecked (x402 shape) at the recorded amount", async () => {
    const { parsed, raw } = recorded("mainnet-v0-transfer");
    assertShape(parsed, raw, 0);
    const wallet = "22CdX2YyLMNb3XJ4cV2VtxbJ7ivQbf59HSpXEyfCSeBb";
    const payTo = "AQqnMFBwGZEoti85aTVRy8XYpKrho7GaMDx9ZB3CEeKA";
    const a = approvedFor(wallet, payTo, "1000");
    expect(solanaAccounts(a)).toEqual({
      payer: "3876j2JGAFTerbRPx1SX8ifp7GBU6pfaKSjtBEXRkZAm",
      payee: "2V47kNnc5hpvPDuZjVKvktfZnPdk5Dac96BZkLJDYNsR",
    });
    const answers = await readRecorded(parsed, raw, a);
    expect(answers).toMatchObject([
      {
        kind: "reading",
        reading: {
          succeeded: true,
          block: { number: "482231435", time: 1_797_429_857 },
          transfers: [{ from_owner: wallet, to_owner: payTo, amount: "1000", bound: false }],
          facts: [],
        },
      },
      { kind: "reading" },
    ]);
  });

  it("reads a recorded legacy USDC transferChecked beside a no-op createIdempotent", async () => {
    const { parsed, raw } = recorded("mainnet-legacy-transfer");
    assertShape(parsed, raw, "legacy");
    const wallet = "taknH8Uw2TuHFsnx8HSoCUk4xZTjv8iEKpSsqwZPc6E";
    const payTo = "makdFUsYRR7wPQsHgyMH9t47SfWywN9jTyiwfJi7zW4";
    const answers = await readRecorded(parsed, raw, approvedFor(wallet, payTo, "546236588"));
    expect(answers).toMatchObject([
      {
        kind: "reading",
        reading: {
          transfers: [{ from_owner: wallet, to_owner: payTo, amount: "546236588" }],
          facts: [],
        },
      },
      { kind: "reading" },
    ]);
  });

  it("reads a recorded v0 swap with a lookup table and inner instructions", async () => {
    const { parsed, raw } = recorded("mainnet-v0-lookup-swap");
    assertShape(parsed, raw, 0);
    const a = approvedFor("26kiTnCrudeLKjpdvYm23muqtdRETxsHadthkPMUP1oH", PAY_TO, "1");
    // its outer `syncNative` and `closeAccount` are not known to move no tokens
    expect((await readRecorded(parsed, raw, a)).map((x) => x.kind)).toEqual([
      "unusable",
      "unusable",
    ]);
    // with those two made `revoke` in both reads (type and raw tag 5), the rest reads in full: the
    // loaded keys in order, the inner groups of both reads, each inner Token instruction tied to
    // its raw data
    const renamed = structuredClone(parsed);
    const retagged = structuredClone(raw);
    const rawOuter = (retagged.transaction as { message: { instructions: Obj[] } }).message
      .instructions;
    (renamed.transaction as { message: { instructions: Obj[] } }).message.instructions.forEach(
      (ix, i) => {
        const p = ix.parsed as Obj | undefined;
        if (ix.program !== "spl-token" || p === undefined) return;
        p.type = "revoke";
        (rawOuter[i] as Obj).data = b58.decode(Uint8Array.from([5]));
      },
    );
    const answers = await readRecorded(renamed, retagged, a);
    expect(answers).toMatchObject([
      { kind: "reading", reading: { succeeded: true, transfers: [], facts: [] } },
      { kind: "reading" },
    ]);
  });
});
