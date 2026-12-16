// The Solana accounts of `chain_payment` (ADR-019a §3.3, §3a.3): base58 and the associated token
// accounts, checked against `@solana/kit` (an independent implementation, a dev dependency only).
import { createHash } from "node:crypto";

import {
  type Address,
  address,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getProgramDerivedAddress,
  isOffCurveAddress,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import type { Approved } from "../src/chain/shared.js";
import {
  ATA_PROGRAM,
  TOKEN_PROGRAM,
  associatedTokenAccount,
  fromBase58,
  isAddress,
  onCurve,
  programAddress,
  solanaAccounts,
  toBase58,
} from "../src/chain/solana-accounts.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const b58 = getBase58Decoder();
const filled = (n: number, size = 32) => b58.decode(new Uint8Array(size).fill(n));
/** 32 bytes that vary with `i`: a spread of owners, about half of them off the curve. */
const bytesOf = (i: number) => new Uint8Array(createHash("sha256").update(`owner-${i}`).digest());

/** ATA(owner) as @solana/kit derives it. */
const kitAta = async (owner: string, mint = USDC): Promise<string> => {
  const e = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(ATA_PROGRAM),
    seeds: [e.encode(address(owner)), e.encode(address(TOKEN_PROGRAM)), e.encode(address(mint))],
  });
  return pda;
};

const WALLET = filled(11);
const PAY_TO = filled(12);
const approved: Approved = {
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  wallet: WALLET,
  pay_to: PAY_TO,
  asset: USDC,
  amount: "1000000",
  nonce: `0x${"0f1e2d3c".repeat(8)}`,
  nonce_at_ms: Date.parse("2026-12-18T10:00:00Z"),
};

describe("Solana base58 (ADR-019a §3.1)", () => {
  it("encodes and decodes as @solana/kit does, leading zero bytes included", () => {
    const enc = getBase58Encoder();
    for (let i = 0; i < 64; i++) {
      const bytes = bytesOf(i);
      bytes.fill(0, 0, i % 4);
      const text = b58.decode(bytes);
      expect(toBase58(bytes)).toBe(text);
      expect(fromBase58(text)).toEqual(new Uint8Array(enc.encode(text)));
    }
    expect(toBase58(new Uint8Array(0))).toBe("");
    expect(fromBase58("")).toEqual(new Uint8Array(0));
  });

  it("refuses a text out of the alphabet or too long", () => {
    for (const bad of ["0", "O", "I", "l", "abc+", "x".repeat(2_049)])
      expect(fromBase58(bad)).toBeNull();
    expect(fromBase58("x".repeat(2_048))).not.toBeNull();
  });

  it("takes an address only as base58 of exactly 32 bytes", () => {
    expect(isAddress(WALLET)).toBe(true);
    expect(isAddress(USDC)).toBe(true);
    expect(isAddress(filled(1, 31))).toBe(false);
    expect(isAddress(filled(1, 33))).toBe(false);
    expect(isAddress(`0x${"11".repeat(20)}`)).toBe(false);
    expect(isAddress(42)).toBe(false);
    // the System program: 32 zero bytes, the shortest address text
    expect(isAddress("1".repeat(32))).toBe(true);
  });
});

describe("the ed25519 on-curve test of program-derived addresses", () => {
  const le = (y: bigint) => {
    const out = new Uint8Array(32);
    for (let i = 0, v = y; i < 32; i++, v >>= 8n) out[i] = Number(v & 0xffn);
    return out;
  };
  const P = 2n ** 255n - 19n;

  it("puts the identity (y = 1), y = p − 1 and the base point on the curve", () => {
    expect(onCurve(le(1n))).toBe(true);
    expect(onCurve(le(P - 1n))).toBe(true);
    // the RFC 8032 base point, y = 4/5
    const base = Uint8Array.from(Buffer.from("58" + "66".repeat(31), "hex"));
    expect(onCurve(base)).toBe(true);
    // the sign bit (bit 255) does not change the answer
    const signed = le(1n);
    signed[31] = 0x80;
    expect(onCurve(signed)).toBe(true);
    // y = 2 is off the curve; a non-canonical y is reduced (p reads as 0, p + 1 as 1)
    expect(onCurve(le(2n))).toBe(false);
    expect(onCurve(le(P))).toBe(onCurve(le(0n)));
    expect(onCurve(le(P + 1n))).toBe(true);
  });

  it("agrees with @solana/kit's own curve test on 128 points (C4 on #1446)", () => {
    let on = 0;
    for (let i = 0; i < 128; i++) {
      const bytes = bytesOf(i);
      const mine = onCurve(bytes);
      expect(mine, String(i)).toBe(!isOffCurveAddress(b58.decode(bytes) as Address));
      if (mine) on++;
    }
    // both answers occur, so the comparison checks something
    expect(on).toBeGreaterThan(20);
    expect(on).toBeLessThan(108);
  });

  it("reads only 32 bytes as a point: other lengths are no point (C4 on #1446)", () => {
    expect(onCurve(le(1n))).toBe(true);
    for (const n of [0, 31, 33, 64])
      expect(onCurve(new Uint8Array(n).fill(1)), String(n)).toBe(false);
  });

  it("puts a program-derived address of @solana/kit off the curve", async () => {
    const [pda] = await getProgramDerivedAddress({
      programAddress: address(ATA_PROGRAM),
      seeds: ["x"],
    });
    expect(onCurve(fromBase58(pda) ?? new Uint8Array())).toBe(false);
  });
});

describe("Solana associated token accounts (ADR-019a §3.3)", () => {
  it("derives ATA(w) and ATA(p) of an approval as @solana/kit does", async () => {
    expect(solanaAccounts(approved)).toEqual({
      payer: await kitAta(WALLET),
      payee: await kitAta(PAY_TO),
    });
  });

  it("agrees with @solana/kit on 64 owners and two mints, on- and off-curve alike", async () => {
    for (let i = 0; i < 64; i++) {
      const owner = b58.decode(bytesOf(i));
      const mint = i % 2 === 0 ? USDC : DEVNET_USDC;
      expect(associatedTokenAccount(owner, mint), owner).toBe(await kitAta(owner, mint));
    }
  });

  it("derives the ATA of a program-derived (off-curve) owner, as a smart wallet has", async () => {
    const [smart] = await getProgramDerivedAddress({
      programAddress: filled(18) as Address,
      seeds: ["wallet"],
    });
    expect(associatedTokenAccount(smart, USDC)).toBe(await kitAta(smart));
  });

  it("tries bumps 255 down to 1 only, as the runtime does, and then derives nothing", () => {
    const tried: number[] = [];
    const seeds = [new Uint8Array(32)];
    const program = fromBase58(ATA_PROGRAM) ?? new Uint8Array();
    const allOn = (bytes: Uint8Array) => {
      // each candidate is sha256(seeds, bump, program, marker): recover the bump it used
      for (let bump = 0; bump < 256; bump++) {
        const h = createHash("sha256").update(seeds[0] ?? new Uint8Array());
        h.update(Uint8Array.of(bump)).update(program).update("ProgramDerivedAddress");
        if (Buffer.from(h.digest()).equals(Buffer.from(bytes))) tried.push(bump);
      }
      return true;
    };
    expect(programAddress(seeds, program, allOn)).toBeNull();
    expect(tried).toEqual(Array.from({ length: 255 }, (_, i) => 255 - i));
  });

  it("derives a published ATA: USDC of a known mainnet wallet (C4 on #1446)", () => {
    expect(associatedTokenAccount("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", USDC)).toBe(
      "FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B",
    );
  });

  it("takes at most 15 seeds of at most 32 bytes, as the runtime and @solana/kit", async () => {
    const program = fromBase58(ATA_PROGRAM) ?? new Uint8Array();
    const seed = new TextEncoder().encode("a");
    const kit = (seeds: Uint8Array[]) =>
      getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds }).then(
        ([pda]) => pda as string,
        () => null,
      );
    for (const seeds of [
      Array.from({ length: 15 }, () => seed),
      Array.from({ length: 16 }, () => seed),
      [new Uint8Array(32)],
      [new Uint8Array(33)],
    ]) {
      const want = await kit(seeds);
      expect(programAddress(seeds, program), `${seeds.length}×${seeds[0]?.length}`).toBe(want);
    }
    // the guard is real: 16 seeds and a 33-byte seed are refused
    expect(await kit(Array.from({ length: 16 }, () => seed))).toBeNull();
    expect(await kit([new Uint8Array(33)])).toBeNull();
  });

  it("derives nothing for an address out of form", () => {
    expect(associatedTokenAccount("0x1234", USDC)).toBeNull();
    expect(associatedTokenAccount(filled(1, 31), USDC)).toBeNull();
    expect(associatedTokenAccount(WALLET, filled(1, 33))).toBeNull();
    expect(solanaAccounts({ ...approved, pay_to: "not-an-address" })).toBeNull();
    expect(solanaAccounts({ ...approved, asset: `0x${"aa".repeat(20)}` })).toBeNull();
  });
});
