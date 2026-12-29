// REAL POSTGRES: one verification signing pass of the worker loop (ADR-032 §3.6). Two tenants, each
// with a decided verification whose signing job is due. The loop (loop.ts) waits its poll interval
// only when its own batch and this pass both did nothing, so the pass's return value is what is
// tested here; the loop itself is not driven.
import { createHash, generateKeyPairSync } from "node:crypto";
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import type { SigningDeps } from "../src/receipt-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";
import { runVerificationSignPass } from "../src/verification-sign-job.js";

const ISS = "https://api.vsignpass.example";

describePg("verification signing pass (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const lines: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vp");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signer = async (): Promise<SigningDeps> => {
    const gate = new SigningGate(
      readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: b64,
          LEVYRAIL_RECEIPT_SIGNING_KID: kid,
          LEVYRAIL_RECEIPT_ISSUER: ISS,
        },
        "production",
      ),
      (l) => lines.push(l),
    );
    await gate.refresh(pgx.worker, new Date());
    expect(gate.on).toBe(true);
    return { gate, log: (l) => lines.push(l) };
  };

  /** A verification of `t`, decided VERIFIED by its read; its signing job queued, not claimed. */
  const decided = async (t: Org): Promise<string> => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    const reads = [
      { check: "title", result: "pass", code: null, evidence: { title_sha256: "x" }, checked_at: "2026-12-24T12:00:03.120Z" },
      { check: "page_found", result: "pass", code: null, evidence: { title_sha256: "x" }, checked_at: "2026-12-24T12:00:03.120Z" },
    ]; // prettier-ignore
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads)}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    return id;
  };
  const jobOf = async (v: string) =>
    (
      await queryRows<{ status: string; claims: number }>(
        pgx.admin,
        sql`select status, claims from verification_sign_jobs where verification_id = ${v}::uuid`,
      )
    )[0];
  const signatures = async (v: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from verification_signatures where verification_id = ${v}::uuid`,
      )
    )[0]?.n ?? 0;
  const pass = (signing: SigningDeps | undefined, db: Db = pgx.worker) => {
    const errors: unknown[] = [];
    return {
      errors,
      run: () =>
        runVerificationSignPass({ db, signing, now: () => new Date() }, 60, 10, (e) => {
          errors.push(e);
        }),
    };
  };

  it("gate off, or no signer: claims nothing (0), both tenants' jobs stay queued and unclaimed", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    const off = await signer();
    off.gate.turnOff(new Date(), "key_unusable");
    for (const s of [off, undefined]) {
      const p = pass(s);
      expect(await p.run()).toBe(0);
      expect(p.errors).toEqual([]);
    }
    for (const v of [va, vb]) expect(await jobOf(v)).toEqual({ status: "queued", claims: 0 });
    // Both still signed once the gate is on (and the next pass finds nothing: the loop waits).
    const on = pass(await signer());
    expect(await on.run()).toBe(2);
    expect(on.errors).toEqual([]);
    for (const v of [va, vb]) {
      expect((await jobOf(v))?.status).toBe("done");
      expect(await signatures(v)).toBe(1);
    }
    expect(await on.run()).toBe(0);
  });

  it("a job that throws is reported and left to its lease; the other tenant's job in the same pass is still signed", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    // The claim is the first execute; the first job's read (the second) fails with no SQLSTATE.
    let executes = 0;
    const flaky = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (q: Parameters<Db["execute"]>[0]) => {
            if (++executes === 2) return Promise.reject(new Error("boom"));
            return target.execute(q);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const p = pass(await signer(), flaky);
    expect(await p.run()).toBe(2);
    expect(p.errors).toHaveLength(1);
    const states = [await jobOf(va), await jobOf(vb)].map((j) => j?.status).sort();
    expect(states).toEqual(["claimed", "done"]);
    expect((await signatures(va)) + (await signatures(vb))).toBe(1);
  });

  // F4-1 (audit round 2): a job claimed but not started goes back at once, as in the other signing
  // passes (jws-sign-job.ts); left to its lease, each stop or slow pass counted as a lapse of it.
  const lapses = async (vs: string[]) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select coalesce(sum(lapses), 0)::int as n from verification_sign_jobs
              where verification_id = any(${`{${vs.join(",")}}`}::uuid[])`,
      )
    )[0]?.n;

  it("a stop gives the jobs not yet started back, with no lapse (F4-1)", async () => {
    const [a, b] = await w.pair();
    const vs = [await decided(a), await decided(b)];
    let asked = 0;
    const errors: unknown[] = [];
    const n = await runVerificationSignPass(
      { db: pgx.worker, signing: await signer(), now: () => new Date() },
      60,
      10,
      (e) => errors.push(e),
      () => asked++ > 0,
    );
    expect([n, errors]).toEqual([2, []]);
    const states = await Promise.all(vs.map(async (v) => (await jobOf(v))?.status));
    expect(states.sort()).toEqual(["done", "queued"]);
    expect(await lapses(vs)).toBe(0);
  });

  it("a job behind a slow one goes back with no lapse, and runs in a later pass (F4-1)", async () => {
    const [a, b] = await w.pair();
    const vs = [await decided(a), await decided(b)];
    // 31 s ahead: the first job still has its lease; the second has less than half of it left.
    const ahead = () => new Date(Date.now() + 31_000);
    const run = async (now: () => Date) =>
      runVerificationSignPass({ db: pgx.worker, signing: await signer(), now }, 60, 10, (e) => {
        throw e;
      });
    // At least these two: a job an earlier case gave back may be due by now too.
    expect(await run(ahead)).toBeGreaterThanOrEqual(2);
    const all = async () =>
      (await Promise.all(vs.map(async (v) => (await jobOf(v))?.status))).sort();
    expect(await all()).toEqual(["done", "queued"]);
    expect(await lapses(vs)).toBe(0);
    // Given back with a retry of 1 s.
    await new Promise((r) => setTimeout(r, 1_100));
    // The later pass also takes any job an earlier case gave back; this case's own are checked.
    expect(await run(() => new Date())).toBeGreaterThanOrEqual(1);
    expect(await all()).toEqual(["done", "done"]);
    for (const v of vs) expect(await signatures(v)).toBe(1);
  });
});
