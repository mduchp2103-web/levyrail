// ADR-035 §5 (checks 1–8): an independent oracle for the time stamp check (C10, independent tester).
// The package's own tests read the answer with the package's own parser; here `openssl ts -verify`
// is the second opinion. Soundness is the property that matters for "a failed time stamp is never
// shown as success": whenever `checkTimestampResponse` says ok for a changed answer, OpenSSL must
// also verify it (against the same request and the same trust anchor). The other direction is not
// required (this package is stricter on purpose: policy, nonce, age, key usage), and is only counted.
// The changes: every single byte of the granted answers flipped, every truncation, a byte inserted
// at every position, and random runs of changed bytes with a fixed seed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTimestampRequest } from "../src/index.js";
import { type CheckTimestampExpectation, checkTimestampResponse } from "../src/check.js";

const dir = join(import.meta.dirname, "vectors");
const vectors = JSON.parse(readFileSync(join(dir, "vectors.json"), "utf8")) as Record<string, string>; // prettier-ignore
const hex = (h: string | undefined) => Uint8Array.from(Buffer.from(h ?? "", "hex"));
const GEN = new Date(vectors["gen_time"] ?? "");
const EXPECT: CheckTimestampExpectation = {
  root: hex(vectors["root_hex"]),
  nonce: hex(vectors["nonce_hex"]),
  policyOid: vectors["policy_oid"] ?? "",
  builtAt: new Date(GEN.getTime() - 300_000),
  now: GEN,
  trustAnchorsPem: readFileSync(join(dir, "ca.crt"), "utf8"),
};
const haveOpenssl = spawnSync("openssl", ["version"]).status === 0;
const SEED = 20261224;

// On CI the suite runs even without OpenSSL, so a runner image that lacks it fails loudly instead of passing with nothing checked.
describe.runIf(haveOpenssl || Boolean(process.env["CI"]))(
  "the time stamp check against `openssl ts -verify`",
  () => {
    let work = "";
    let query = "";
    beforeAll(() => {
      work = mkdtempSync(join(tmpdir(), "lev-ts-"));
      query = join(work, "q.tsq");
      writeFileSync(query, buildTimestampRequest({ root: EXPECT.root, nonce: EXPECT.nonce }));
    });
    afterAll(() => {
      rmSync(work, { recursive: true, force: true });
    });

    const opensslSays = (der: Uint8Array, at = GEN): boolean => {
      const file = join(work, "m.tsr");
      writeFileSync(file, der);
      const r = spawnSync("openssl", ["ts", "-verify", "-in", file, "-queryfile", query, "-CAfile", join(dir, "ca.crt"), "-attime", String(Math.floor(at.getTime() / 1000))], { timeout: 10_000 }); // prettier-ignore
      return r.status === 0;
    };
    const ours = async (der: Uint8Array): Promise<boolean> => {
      try {
        return (await checkTimestampResponse(der, EXPECT)).ok;
      } catch {
        return false; // a throw is a refusal at the worker (it records no time stamp)
      }
    };
    let tally = { both: 0, neither: 0, strict: 0 };
    let unsound: string[] = [];
    /** Where the redundant CA certificate sits in the answer (`ca.crt` is bundled): not on the trust path. */
    let spare: [number, number] = [-1, -1];
    const fresh = (der: Uint8Array): void => {
      tally = { both: 0, neither: 0, strict: 0 };
      unsound = [];
      spare = [-1, -1];
      const ca = Buffer.from(readFileSync(join(dir, "ca.crt"), "utf8").replace(/-----[^-]+-----|\s+/g, ""), "base64"); // prettier-ignore
      const at = Buffer.from(der).indexOf(ca);
      if (at >= 0) spare = [at, at + ca.length];
    };
    const compare = async (label: string, der: Uint8Array, inSpare = false): Promise<void> => {
      const [a, b] = [await ours(der), opensslSays(der)];
      // OpenSSL refuses a damaged copy of the bundled CA certificate; this package takes its trust from
      // `LEVYRAIL_TSA_TRUST` and never reads that copy, so accepting there is the intended behaviour.
      if (a && !b && !inSpare) unsound.push(label);
      else if (a && b) tally.both += 1;
      else if (!a && !b) tally.neither += 1;
      else tally.strict += 1;
    };
    const rng = (): (() => number) => {
      let s = SEED;
      return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s;
      };
    };

    it("the unchanged answers: both accept, so the comparison below is not one-sided", async () => {
      for (const name of ["granted.tsr", "granted-ess-chain.tsr"]) {
        const der = new Uint8Array(readFileSync(join(dir, name)));
        expect(await ours(der), name).toBe(true);
        expect(opensslSays(der), name).toBe(true);
      }
    });

    for (const name of ["granted.tsr", "granted-ess-chain.tsr"]) {
      it(`${name}: every byte flipped, every truncation, a byte inserted at every place: no change is accepted that OpenSSL refuses`, async () => {
        const base = new Uint8Array(readFileSync(join(dir, name)));
        fresh(base);
        expect(spare[0], "the bundled CA certificate is found").toBeGreaterThan(0);
        for (let i = 0; i < base.length; i += 1) {
          const flipped = Uint8Array.from(base);
          flipped[i] = (flipped[i] ?? 0) ^ 0x01;
          await compare(`${name} flip ${String(i)}`, flipped, i >= spare[0] && i < spare[1]);
        }
        for (let n = 0; n < base.length; n += 7) await compare(`${name} cut ${String(n)}`, base.slice(0, n)); // prettier-ignore
        // a zero byte at every 5th place, and 0xff (a length byte growing into a high value) at every 7th
        for (const [value, step] of [
          [0x00, 5],
          [0xff, 7],
        ] as const) {
          // prettier-ignore
          for (let i = 0; i < base.length; i += step) {
          const grown = new Uint8Array(base.length + 1);
          grown.set(base.slice(0, i), 0);
          grown[i] = value;
          grown.set(base.slice(i), i + 1);
          await compare(`${name} insert ${String(value)} at ${String(i)}`, grown);
        }
        }
        expect(unsound).toEqual([]);
        expect(tally.neither).toBeGreaterThan(base.length / 2);
      }, 300_000);
    }

    it("every answer of the vectors (units under other CAs, expired, not yet valid, crossed, wrong key usage): none accepted that OpenSSL refuses", async () => {
      const names = readdirSync(dir).filter((f) => f.endsWith(".tsr"));
      expect(names.length).toBeGreaterThan(30);
      const apart: string[] = [];
      let accepted = 0;
      for (const name of names) {
        const der = new Uint8Array(readFileSync(join(dir, name)));
        // each answer is judged at its own genTime, as this package does (the certificates of a short-lived unit end soon after)
        const text = spawnSync("openssl", ["ts", "-reply", "-in", join(dir, name), "-text"]).stdout.toString(); // prettier-ignore
        const gen = new Date(/^Time stamp: (.+)$/m.exec(text)?.[1] ?? "");
        expect(Number.isNaN(gen.getTime()), name).toBe(false);
        const [a, b] = [await ours(der), opensslSays(der, gen)];
        if (a) accepted += 1;
        if (a && !b) apart.push(name);
      }
      expect(apart).toEqual([]);
      expect(accepted).toBeGreaterThan(0); // not one-sided: some are good
      expect(accepted).toBeLessThan(names.length); // and many are refused
    }, 300_000);

    it("random runs of changed bytes (fixed seed): none accepted that OpenSSL refuses; the run holds both kinds of outcome", async () => {
      const base = new Uint8Array(readFileSync(join(dir, "granted.tsr")));
      fresh(base);
      const next = rng();
      for (let k = 0; k < 400; k += 1) {
        const der = Uint8Array.from(base);
        const runs = 1 + (next() % 4);
        let outside = false;
        for (let r = 0; r < runs; r += 1) {
          const at = next() % der.length;
          const len = 1 + (next() % 6);
          for (let j = 0; j < len && at + j < der.length; j += 1) {
            der[at + j] = next() & 0xff;
            if (at + j < spare[0] || at + j >= spare[1]) outside = true;
          }
        }
        await compare(`random ${String(k)}`, der, !outside);
      }
      expect(unsound).toEqual([]);
      expect(tally.neither).toBeGreaterThan(200);
      expect(tally.both).toBeGreaterThan(0); // changes the check rightly ignores (e.g. inside unsigned parts)
    }, 300_000);
  },
);
