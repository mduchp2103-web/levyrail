// The Solana accounts of the on-chain check `chain_payment` (ADR-019a §3.3, §3a.3): base58, the
// associated token accounts ATA(w) and ATA(p) of an approval, and the program-derived address
// rule they follow (`findProgramAddress`, with the ed25519 on-curve test in `bigint`), so that no
// runtime dependency is added. `solana.ts` reads with these; `test/chain-solana-accounts.test.ts`
// checks them against `@solana/kit`, an independent implementation.
import { createHash } from "node:crypto";

import type { Approved } from "./shared.js";

/** The classic SPL Token program: the only one whose transfers are read (ADR-019a §3.2). */
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** The Associated Token Account program, whose addresses ATA(w) and ATA(p) are (§3.3). */
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/** The longest base58 text read: 1232 bytes (a whole transaction) are at most 1683 characters. */
const MAX_DATA = 2_048;
/** The runtime's seed bounds: 16 seeds with the bump (its `MAX_SEEDS`), 32 bytes each. */
const MAX_USER_SEEDS = 15;
const MAX_SEED_BYTES = 32;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]*$/;

/** The bytes a base58 text encodes (leading `1`s are zero bytes), or `null` out of form. */
export const fromBase58 = (s: string): Uint8Array | null => {
  if (s.length > MAX_DATA || !BASE58.test(s)) return null;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.push(Number(n & 0xffn));
  for (const c of s) {
    if (c !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
};

/** The base58 text of the bytes (each leading zero byte is a `1`). */
export const toBase58 = (bytes: Uint8Array): string => {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  for (; n > 0n; n /= 58n) s = `${ALPHABET[Number(n % 58n)] ?? ""}${s}`;
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
};

/** A Solana address: base58 of exactly 32 bytes, case kept (§3.1). */
export const isAddress = (x: unknown): x is string =>
  typeof x === "string" && x.length >= 32 && x.length <= 44 && fromBase58(x)?.length === 32;

// ---- Program-derived addresses (ed25519 arithmetic in `bigint`, no dependency) ----

const P = 2n ** 255n - 19n;
const pow = (b: bigint, e: bigint): bigint => {
  let r = 1n;
  for (let x = b % P, k = e; k > 0n; k >>= 1n, x = (x * x) % P) if (k & 1n) r = (r * x) % P;
  return r;
};
const D = (((-121665n * pow(121666n, P - 2n)) % P) + P) % P;

/**
 * The 32 bytes decode to a point of ed25519 as the runtime's `is_on_curve` reads them: `y` from the
 * low 255 bits, reduced, and on the curve when `(y² − 1) / (d·y² + 1)` is a square (or zero).
 * As curve25519-dalek's `decompress`: a non-canonical `y` (≥ p) is reduced, not refused, and the
 * sign bit is ignored, so x = 0 with the sign bit set is on the curve (`@solana/kit` refuses that
 * one case; no hash of `findProgramAddress` meets it in practice). `d·y² + 1` is never 0, since
 * −1/d is not a square, so the zero ratio comes only from y = ±1. Only 32 bytes encode a point:
 * any other length is none (a hash of `findProgramAddress` is always 32).
 */
export const onCurve = (bytes: Uint8Array): boolean => {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i] ?? 0);
  y = (y & ((1n << 255n) - 1n)) % P;
  const y2 = (y * y) % P;
  const ratio = (((y2 - 1n + P) % P) * pow((D * y2 + 1n) % P, P - 2n)) % P;
  return ratio === 0n || pow(ratio, (P - 1n) / 2n) === 1n;
};

/**
 * `findProgramAddress`: the first bump from 255 down to 1 whose hash is off the curve, as the
 * runtime tries them (bump 0 never: `for _ in 0..u8::MAX` from 255). `isOnCurve` is
 * the curve test, a parameter only so that a test can make every hash land on the curve. As the
 * runtime: at most 16 seeds with the bump, so 15 here, each at most 32 bytes; else nothing.
 */
export const programAddress = (
  seeds: readonly Uint8Array[],
  program: Uint8Array,
  isOnCurve: (bytes: Uint8Array) => boolean = onCurve,
): string | null => {
  if (seeds.length > MAX_USER_SEEDS || seeds.some((seed) => seed.length > MAX_SEED_BYTES))
    return null;
  for (let bump = 255; bump >= 1; bump--) {
    const h = createHash("sha256");
    for (const seed of seeds) h.update(seed);
    h.update(Uint8Array.of(bump)).update(program).update("ProgramDerivedAddress");
    const out = new Uint8Array(h.digest());
    if (!isOnCurve(out)) return toBase58(out);
  }
  return null;
};

const TOKEN_PROGRAM_BYTES = fromBase58(TOKEN_PROGRAM);
const ATA_PROGRAM_BYTES = fromBase58(ATA_PROGRAM);

/** ATA(owner) of the mint under the classic Token program; off-curve owners allowed (§3.3). */
export const associatedTokenAccount = (owner: string, mint: string): string | null => {
  if (!isAddress(owner) || !isAddress(mint)) return null;
  const o = fromBase58(owner);
  const m = fromBase58(mint);
  // every decode is checked: a bad one derives nothing, never an address from an empty seed
  if (o === null || m === null || TOKEN_PROGRAM_BYTES === null || ATA_PROGRAM_BYTES === null)
    return null;
  return programAddress([o, TOKEN_PROGRAM_BYTES, m], ATA_PROGRAM_BYTES);
};

/**
 * ATA(w) and ATA(p) of the approval, for `JudgeInput.accounts` (§3a.3), or `null` when the
 * approval's wallet, `pay_to` or mint is not a Solana address.
 */
export const solanaAccounts = (a: Approved): { payer: string; payee: string } | null => {
  const payer = associatedTokenAccount(a.wallet, a.asset);
  const payee = associatedTokenAccount(a.pay_to, a.asset);
  return payer === null || payee === null ? null : { payer, payee };
};
