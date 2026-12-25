import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkTimestampResponse, type CheckTimestampExpectation } from "../src/check.js";

/**
 * Attack file for the time stamp check (ADR-035 §3.3; checks 1-8). One good answer, every byte
 * changed three ways, every prefix, trailing bytes, and a few hand-made structures: the check
 * never throws; an `ok` is only ever given for bytes that say exactly what the original says (the
 * same genTime and signer subject, the token returned exactly as sent); no change to the answer
 * makes the time later or earlier, or another signer.
 */
const dir = join(import.meta.dirname, "vectors");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<
  string,
  string
>;
const bytes = (hex: string | undefined): Uint8Array =>
  Uint8Array.from(Buffer.from(hex ?? "", "hex"));
const GEN = new Date(vectors["gen_time"] ?? "");
const GRANTED = new Uint8Array(readFileSync(join(dir, "granted.tsr")));
const EXPECT: CheckTimestampExpectation = {
  root: bytes(vectors["root_hex"]),
  nonce: bytes(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: GEN,
  trustAnchorsPem: readFileSync(join(dir, "ca.crt"), "utf8"),
};

type R = Awaited<ReturnType<typeof checkTimestampResponse>>;
const run = async (b: Uint8Array): Promise<R | "threw"> => {
  try {
    return await checkTimestampResponse(b, EXPECT);
  } catch {
    return "threw";
  }
};

describe("one good answer, changed", () => {
  it("the control is accepted", async () => {
    const r = await run(GRANTED);
    expect(r).toMatchObject({ ok: true });
  });

  /** Each embedded certificate (`30 82 LL LL 30 82 ...`) as [start, end), in the order of the token. */
  const certificates = (t: Uint8Array): [number, number][] => {
    const found: [number, number][] = [];
    for (let i = 0; i + 6 < t.length; i++)
      if (t[i] === 0x30 && t[i + 1] === 0x82 && t[i + 4] === 0x30 && t[i + 5] === 0x82)
        found.push([i, i + 4 + (((t[i + 2] ?? 0) << 8) | (t[i + 3] ?? 0))]);
    return found;
  };

  // `granted.tsr` carries the unit's certificate and a copy of the root, which is also the trust
  // anchor, so the copy is not needed to chain. `via-intermediate.tsr` carries the unit and the
  // issuing CA, which is needed. Every change to a byte that the signature, the digests or the chain
  // reads is refused; the only changes that stay `ok` are the status 0 -> 1 (`grantedWithMods`, by
  // design, ADR-035 §3.3 1) and bytes of a certificate the chain does not use.
  it.each([
    ["granted.tsr", [1]],
    ["via-intermediate.tsr", []],
  ] as const)(
    "%s: every byte changed three ways: never a throw; an ok says what the original says; only unused certificate bytes and the status 0 to 1 pass",
    async (name, unusedCertificates) => {
      const T = new Uint8Array(readFileSync(join(dir, name)));
      const original = await checkTimestampResponse(T, EXPECT);
      if (!original.ok) throw new Error("control");
      const certs = certificates(T);
      expect(certs).toHaveLength(2);
      const stray: string[] = [];
      for (let i = 0; i < T.length; i++) {
        for (const x of [0x01, 0x80, 0xff]) {
          const m = T.slice();
          m[i] = (m[i] ?? 0) ^ x;
          const r = await run(m);
          expect(r, `${name} byte ${i}`).not.toBe("threw");
          if (r === "threw" || !r.ok) continue;
          expect(r.genTime.getTime(), `${name} byte ${i}`).toBe(original.genTime.getTime());
          expect(r.tsa, `${name} byte ${i}`).toBe(original.tsa);
          // the token (the answer after its status, from byte 9) comes back exactly as sent
          expect(Buffer.from(r.token).equals(Buffer.from(m.slice(9))), `${name} byte ${i}`).toBe(
            true,
          );
          const c = certs.findIndex(([start, end]) => i >= start && i < end);
          const allowed =
            (i === 8 && x === 0x01) || (c >= 0 && unusedCertificates.includes(c as never));
          if (!allowed) stray.push(`${i}^${x.toString(16)}`);
        }
      }
      expect(stray, `${name}: changes that stayed ok where they should not`).toEqual([]);
    },
    600_000,
  );

  it("the status byte: only 0 and 1 are a grant", async () => {
    for (const status of [2, 3, 4, 5, 0x7f, 0x80, 0xff]) {
      const m = GRANTED.slice();
      m[8] = status;
      const r = await run(m);
      expect(r === "threw" ? true : r.ok, `status ${status}`).toBe(false);
    }
  });

  it("every prefix and every trailing byte is refused, never a throw", async () => {
    for (let n = 0; n < GRANTED.length; n++) {
      const r = await run(GRANTED.slice(0, n));
      expect(r, `prefix ${n}`).not.toBe("threw");
      expect(r === "threw" ? true : r.ok, `prefix ${n}`).toBe(false);
    }
    for (const tail of [[0], [0x30, 0x00], [0xff], [0x00, 0x00]]) {
      const m = new Uint8Array(GRANTED.length + tail.length);
      m.set(GRANTED);
      m.set(tail, GRANTED.length);
      const r = await run(m);
      expect(r === "threw" ? true : r.ok, `tail ${tail.join(",")}`).toBe(false);
    }
  }, 600_000);
});
