// REAL POSTGRES: the worker signs confirmations and withdrawals (ADR-034 §3.3). Two agencies with a
// client org each. What it stores verifies with the SDK; nothing unchecked is stored; a refusal and an
// unknown outcome are handled as for a receipt (ADR-018a §2.4, rule 5).
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
  type ConfirmationSignJob,
  type Db,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  claimConfirmationSignJobs,
  confirmReceiptAsAgency,
  confirmationSignInput,
  listConfirmations,
  recordConfirmationSignature,
  withOrg,
} from "@levyrail/db";
import { verifyConfirmation } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type Client, confirmationWorld } from "../../../packages/db/test/confirmation-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { runConfirmationSign, runConfirmationSignPass } from "../src/confirmation-sign-job.js";
import type { JwsSubject } from "../src/jws-sign-job.js";
import type { SigningDeps } from "../src/receipt-sign-job.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";

const ISS = "https://api.csignjob.example";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
const now = () => new Date();

describePg("the confirmation signing job (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  const lines: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cj");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signer = async (over: Partial<SigningDeps> = {}): Promise<SigningDeps> => {
    const config = readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), // prettier-ignore
        LEVYRAIL_RECEIPT_SIGNING_KID: kid,
        LEVYRAIL_RECEIPT_ISSUER: ISS,
      },
      "production",
    );
    const gate = new SigningGate(config, (l) => lines.push(l));
    expect(await gate.refresh(pgx.worker, now())).toBe(true);
    return { gate, log: (l) => lines.push(l), ...over };
  };
  const confirm = async (t: Client, receiptId?: string, withdraws: string | null = null) => {
    const receipt = receiptId ?? (await w.verification(t));
    const userId = await w.agent(t);
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, { userId, kind: "verification", receiptId: receipt, withdraws }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return { receipt, id: r.confirmationId };
  };
  const claimed = async (id: string): Promise<ConfirmationSignJob> => {
    const j = (await claimConfirmationSignJobs(pgx.worker, 100, 60)).find(
      (x) => x.confirmationId === id,
    );
    if (j === undefined) throw new Error("no job was claimed");
    return j;
  };
  const listed = (t: Client, receiptId: string) =>
    withOrg(pgx.app, t.org, (tx) => listConfirmations(tx, { kind: "verification", receiptId }));
  const state = async (id: string) =>
    (
      await queryRows<{ status: string; n: number }>(
        pgx.admin,
        sql`select status, (select count(*)::int from confirmation_signatures s where s.confirmation_id = j.confirmation_id) as n
              from confirmation_sign_jobs j where confirmation_id = ${id}::uuid`,
      )
    )[0];
  const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x: raw.toString("base64url"), status: "active" }] }; // prettier-ignore

  it("signs a confirmation and its withdrawal in each org; the listed JWS verifies with the SDK", async () => {
    for (const t of await w.clients()) {
      const c = await confirm(t);
      const back = await confirm(t, c.receipt, c.id);
      for (const id of [c.id, back.id]) {
        expect(await runConfirmationSign(pgx.worker, await signer(), await claimed(id), now)).toBe("signed"); // prettier-ignore
        expect(await state(id)).toEqual({ status: "done", n: 1 });
        await w.raw(sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null
                         where status = 'claimed'`);
      }
      const rows = await listed(t, c.receipt);
      expect(rows.map((r) => [r.id, r.withdraws, r.state])).toEqual([
        [c.id, null, "withdrawn"],
        [back.id, c.id, null],
      ]);
      for (const r of rows) {
        const v = await verifyConfirmation(r.signatures[0]?.jws ?? "", jwks, {
          expectedIssuer: ISS,
          expectedConfirmationId: r.id,
        });
        expect(v).toMatchObject({ result: "valid", kid });
        expect(v.payload).toMatchObject({ as: "agency", withdraws: r.withdraws, receipt_id: c.receipt }); // prettier-ignore
      }
    }
  });

  it("with signing off the job waits; an erased org's job ends; a lapsed lease touches nothing", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await confirm(A), await confirm(B)];
    const off = await signer();
    off.gate.turnOff(now(), "key_unusable");
    expect(await runConfirmationSign(pgx.worker, off, await claimed(a.id), now)).toBe("released");
    expect(await state(a.id)).toEqual({ status: "queued", n: 0 });
    await w.raw(sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null,
                      run_after = now() where confirmation_id in (${a.id}::uuid, ${b.id}::uuid)`);
    const j = await claimed(b.id);
    const late = () => new Date(j.leaseUntil.getTime());
    expect(await runConfirmationSign(pgx.worker, await signer(), j, late)).toBe("lease_lapsed");
    expect(await state(b.id)).toEqual({ status: "claimed", n: 0 });
    await w.markErased(B.org);
    expect(await runConfirmationSign(pgx.worker, await signer(), j, now)).toBe("ended_org_erased");
    expect(await state(b.id)).toEqual({ status: "cancelled", n: 0 });
  });

  it("a signature or a payload that the SDK refuses is never recorded", async () => {
    const [A, B] = await w.clients();
    const [a, b] = [await confirm(A), await confirm(B)];
    const ja = await claimed(a.id);
    const held = await signer();
    const input: JwsSubject["input"] = async () => ({
      ...(await confirmationSignInput(pgx.worker, ja)),
      email: "client@example.test",
    });
    expect(await runConfirmationSign(pgx.worker, held, ja, now, { input })).toBe("held_payload_malformed"); // prettier-ignore
    expect(held.gate.on).toBe(true);
    expect(await state(a.id)).toEqual({ status: "queued", n: 0 });
    await w.raw(sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null,
                      run_after = now() where confirmation_id in (${a.id}::uuid, ${b.id}::uuid)`);
    const bad = await signer({ sign: () => new Uint8Array(64) });
    expect(await runConfirmationSign(pgx.worker, bad, await claimed(b.id), now)).toBe("self_check_failed"); // prettier-ignore
    expect(bad.gate.on).toBe(false);
    expect(await state(b.id)).toEqual({ status: "queued", n: 0 });
    // too large for the store: only this job waits
    const c = await confirm(A);
    const big = await signer();
    const large: JwsSubject["input"] = () => Promise.resolve({ x: "x".repeat(20_000) });
    expect(await runConfirmationSign(pgx.worker, big, await claimed(c.id), now, { input: large })).toBe("held_too_large"); // prettier-ignore
    expect([big.gate.on, await state(c.id)]).toEqual([true, { status: "queued", n: 0 }]);
    expect(lines).toContain(`signing_held_for_review confirmation=${c.id} kid=${kid} reason=payload_too_large`); // prettier-ignore
    expect(lines.join("\n")).not.toContain("client@example.test");
    expect(lines).toContain(`signing_held_for_review confirmation=${a.id} kid=${kid} reason=payload_malformed`); // prettier-ignore
  });

  it("a key that is not among the published ones signs nothing, and signing stops", async () => {
    const [A] = await w.clients();
    const a = await confirm(A);
    const s = await signer();
    // the gate has read the key; its issuer publishes no such key any more
    const key = s.gate.key;
    vi.spyOn(s.gate, "key", "get").mockReturnValue(
      key && { ...key, issuer: "https://other.example" },
    );
    expect(await runConfirmationSign(pgx.worker, s, await claimed(a.id), now)).toBe("released");
    expect(s.gate.on).toBe(false);
    expect(await state(a.id)).toEqual({ status: "queued", n: 0 });
  });

  it("acts on each refusal of the writer", async () => {
    const [A] = await w.clients();
    const run = async (prepare: (j: ConfirmationSignJob) => Promise<unknown>) => {
      const c = await confirm(A);
      const j = await claimed(c.id);
      const signing = await signer();
      const record: JwsSubject["record"] = async (s) => {
        await prepare(j);
        await recordConfirmationSignature(pgx.worker, j, s);
      };
      const outcome = await runConfirmationSign(pgx.worker, signing, j, now, { record });
      return { outcome, on: signing.gate.on, state: await state(c.id) };
    };
    // signed by another job of the same row meanwhile
    expect(
      await run((j) =>
        w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
                  values (gen_random_uuid(), ${A.org}::uuid, ${j.confirmationId}::uuid, ${kid}, '{}', sha256('{}'), decode(repeat('22', 64), 'hex'))`),
      ),
    ).toMatchObject({ outcome: "ended_already_signed", on: true, state: { status: "done" } });
    expect(
      await run((j) =>
        w.raw(sql`update receipt_confirmations set confirmed_at = confirmed_at - interval '1 second' where id = ${j.confirmationId}::uuid`),
      ),
    ).toMatchObject({ outcome: "released_content_changed", on: true, state: { status: "queued", n: 0 } }); // prettier-ignore
    const retired = (at: string) =>
      w.raw(
        sql`update receipt_signing_keys set retired_at = ${at}::timestamptz where kid = ${kid}`,
      );
    expect(await run(() => retired(now().toISOString()))).toMatchObject({
      outcome: "released",
      on: false,
      state: { status: "queued", n: 0 },
    });
    await w.raw(sql`update receipt_signing_keys set retired_at = null where kid = ${kid}`);
  });

  it("an answer lost after the commit is read back; one lost before it is called once more", async () => {
    const [A, B] = await w.clients();
    const lost = new Error("Connection terminated unexpectedly");
    const [a, b] = [await confirm(A), await confirm(B)];
    const ja = await claimed(a.id);
    let calls = 0;
    const afterCommit: JwsSubject["record"] = async (s) => {
      calls++;
      await recordConfirmationSignature(pgx.worker, ja, s);
      throw lost;
    };
    expect(await runConfirmationSign(pgx.worker, await signer(), ja, now, { record: afterCommit })).toBe("reconciled_signed"); // prettier-ignore
    expect([calls, await state(a.id)]).toEqual([1, { status: "done", n: 1 }]);
    await w.raw(sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null
                     where confirmation_id = ${b.id}::uuid`);
    const jb = await claimed(b.id);
    calls = 0;
    const beforeCommit: JwsSubject["record"] = async (s) => {
      if (++calls === 1) throw lost;
      await recordConfirmationSignature(pgx.worker, jb, s);
    };
    expect(await runConfirmationSign(pgx.worker, await signer(), jb, now, { record: beforeCommit })).toBe("signed"); // prettier-ignore
    expect([calls, await state(b.id)]).toEqual([2, { status: "done", n: 1 }]);
    // another key's signature of the same bytes, from before a rotation, is not this one's
    const d = await confirm(B);
    const jd = await claimed(d.id);
    calls = 0;
    const payloads: Uint8Array[] = [];
    const rotated: JwsSubject["record"] = async (s) => {
      payloads.push(s.payload);
      if (++calls === 1) throw lost;
      await recordConfirmationSignature(pgx.worker, jd, s);
    };
    const stored: JwsSubject["stored"] = () =>
      Promise.resolve(payloads.map((payload) => ({ kid: "lr-202611-00000000", payload })));
    expect(await runConfirmationSign(pgx.worker, await signer(), jd, now, { record: rotated, stored })).toBe("signed"); // prettier-ignore
    expect([calls, await state(d.id)]).toEqual([2, { status: "done", n: 1 }]);
    // lost, and the claim taken by another meanwhile: never called again
    const c = await confirm(A);
    const jc = await claimed(c.id);
    calls = 0;
    const taken: JwsSubject["record"] = async () => {
      calls++;
      await w.raw(sql`update confirmation_sign_jobs set claim_token = gen_random_uuid() where id = ${jc.jobId}::uuid`); // prettier-ignore
      throw lost;
    };
    expect(await runConfirmationSign(pgx.worker, await signer(), jc, now, { record: taken })).toBe("unknown_left"); // prettier-ignore
    expect([calls, await state(c.id)]).toEqual([1, { status: "claimed", n: 0 }]);
  });

  it("a record call: at most two, none once the database answered or the lease has passed", async () => {
    const [A] = await w.clients();
    const j = await claimed((await confirm(A)).id);
    const lost = new Error("Connection terminated unexpectedly");
    const erased = new ReceiptSignRefused("receipt_org_erased");
    let calls = 0;
    const failing =
      (e: Error): JwsSubject["record"] =>
      () => (calls++, Promise.reject(e));
    const run = async (over: Partial<JwsSubject>, s?: Partial<SigningDeps>, clock = now) => {
      calls = 0;
      const outcome = await runConfirmationSign(pgx.worker, await signer(s), j, clock, over).catch((e: unknown) => e); // prettier-ignore
      return [outcome, calls];
    };
    // lost twice, with the claim still live: reported, and left to its lease
    expect(await run({ record: failing(lost) })).toEqual([lost, 2]);
    // lost twice, and stored by the second call: read back
    const sent: Uint8Array[] = [];
    const kept: JwsSubject["record"] = (s) => (calls++, sent.push(s.payload), Promise.reject(lost));
    const found: JwsSubject["stored"] = () =>
      Promise.resolve(sent.length > 1 ? [{ kid, payload: sent[1] as Uint8Array }] : []);
    expect(await run({ record: kept, stored: found })).toEqual(["reconciled_signed", 2]);
    // the database answered: nothing was stored, so nothing is read back or sent again
    const answered = new ReceiptSignerDbError("record_confirmation_signature", "23514", undefined);
    const stored = vi.fn<JwsSubject["stored"]>(() => Promise.resolve([]));
    expect(await run({ record: failing(answered), stored })).toEqual([answered, 1]);
    expect(stored).not.toHaveBeenCalled();
    expect(await state(j.confirmationId)).toEqual({ status: "claimed", n: 0 });
    // the lease passes while the signature is made
    let late = false;
    const sign: SigningDeps["sign"] = (key, b) => (
      (late = true),
      nodeSign(null, b, key.privateKey)
    );
    const clock = () => (late ? j.leaseUntil : now());
    expect(await run({ record: failing(lost) }, { sign }, clock)).toEqual(["lease_lapsed", 0]);
    // the org is erased before the call, or before the check of the claim after a lost one
    const end = vi.fn<JwsSubject["end"]>(() => Promise.resolve(true));
    expect(await run({ record: failing(erased), end })).toEqual(["ended_org_erased", 1]);
    let reads = 0;
    const input: JwsSubject["input"] = () =>
      ++reads > 1 ? Promise.reject(erased) : confirmationSignInput(pgx.worker, j);
    expect(await run({ record: failing(lost), input, end })).toEqual(["ended_org_erased", 1]);
    expect(end).toHaveBeenCalledTimes(2);
    // a job that could not be ended or released was no longer ours: never said to be
    const no = () => Promise.resolve(false);
    expect(await run({ record: failing(erased), end: no })).toEqual(["unknown_left", 1]);
    const changed = new ReceiptSignRefused("receipt_content_changed");
    expect(await run({ record: failing(changed), release: no })).toEqual(["unknown_left", 1]);
  });

  it("a pass claims only while signing is on; a job that throws leaves the others to be signed", async () => {
    await w.raw(sql`delete from confirmation_sign_jobs`);
    const [A, B] = await w.clients();
    const [a, b] = [await confirm(A), await confirm(B)];
    const errors: unknown[] = [];
    const pass = (signing: SigningDeps | undefined, db: Db = pgx.worker) =>
      runConfirmationSignPass({ db, signing, now }, 60, 10, (e) => errors.push(e));
    const off = await signer();
    off.gate.turnOff(now(), "key_unusable");
    for (const s of [off, undefined]) expect(await pass(s)).toBe(0);
    let executes = 0;
    const flaky = new Proxy(pgx.worker, {
      get: (target, prop, receiver) =>
        prop === "execute"
          ? (q: Parameters<Db["execute"]>[0]) =>
              ++executes === 2 ? Promise.reject(new Error("boom")) : target.execute(q)
          : (Reflect.get(target, prop, receiver) as unknown),
    });
    expect(await pass(await signer(), flaky)).toBe(2);
    expect(errors).toHaveLength(1);
    expect([await state(a.id), await state(b.id)].map((s) => s?.status).sort()).toEqual(["claimed", "done"]); // prettier-ignore
    expect(await pass(await signer())).toBe(0);
  });

  it("a content change waits longer with each claim, or ends a job that has nothing left to sign", async () => {
    const [A] = await w.clients();
    const { id } = await confirm(A);
    const input: JwsSubject["input"] = () =>
      Promise.reject(new ReceiptSignRefused("receipt_content_changed"));
    const j = await claimed(id);
    const waits: number[] = [];
    const release: JwsSubject["release"] = (s) => {
      waits.push(s);
      return Promise.resolve(true);
    };
    for (const claims of [1, 2, 6, 7, 500])
      expect(await runConfirmationSign(pgx.worker, await signer(), { ...j, claims }, now, { input, release, endIfVoid: () => Promise.resolve(false) })).toBe("released_content_changed"); // prettier-ignore
    expect(waits).toEqual([60, 120, 1920, 3600, 3600]);
    expect(await runConfirmationSign(pgx.worker, await signer(), j, now, { input, release, endIfVoid: () => Promise.resolve(true) })).toBe("ended_void"); // prettier-ignore
    expect(waits).toHaveLength(5);
  });

  it("a stop gives the jobs not yet started back, with no lapse", async () => {
    await w.raw(sql`delete from confirmation_sign_jobs`);
    const [A, B] = await w.clients();
    const ids = [(await confirm(A)).id, (await confirm(B)).id];
    let asked = 0;
    const errors: unknown[] = [];
    const n = await runConfirmationSignPass(
      { db: pgx.worker, signing: await signer(), now },
      60,
      10,
      (e) => errors.push(e),
      () => asked++ > 0,
    );
    expect([n, errors]).toEqual([2, []]);
    const states = [await state(ids[0] ?? ""), await state(ids[1] ?? "")].map((s) => s?.status);
    expect(states.sort()).toEqual(["done", "queued"]);
    const [r] = await queryRows<{ n: number }>(pgx.admin, sql`select sum(lapses)::int as n from confirmation_sign_jobs`); // prettier-ignore
    expect(r?.n).toBe(0);
  });

  it("a job behind a slow one goes back with no lapse, and runs in a later pass", async () => {
    await w.raw(sql`delete from confirmation_sign_jobs`);
    const [A, B] = await w.clients();
    const ids = [(await confirm(A)).id, (await confirm(B)).id];
    // the clock jumps by more than half of the lease once the first signature is made
    let late = 0;
    const slow = await signer({
      sign: (key, bytes) => {
        late = 31_000;
        return nodeSign(null, bytes, key.privateKey);
      },
    });
    const clock = () => new Date(Date.now() + late);
    const pass = (signing: SigningDeps) =>
      runConfirmationSignPass({ db: pgx.worker, signing, now: clock }, 60, 10, (e) => {
        throw e;
      });
    expect(await pass(slow)).toBe(2);
    const all = async () =>
      [await state(ids[0] ?? ""), await state(ids[1] ?? "")].map((s) => s?.status).sort();
    expect(await all()).toEqual(["done", "queued"]);
    const [r] = await queryRows<{ n: number }>(pgx.admin, sql`select sum(lapses)::int as n from confirmation_sign_jobs`); // prettier-ignore
    expect(r?.n).toBe(0);
    late = 0;
    await w.raw(sql`update confirmation_sign_jobs set run_after = now() where status = 'queued'`);
    expect(await pass(await signer())).toBe(1);
    expect(await all()).toEqual(["done", "done"]);
  });

  it("a claim that is gone before the first read is a lapse, not an error", async () => {
    const [A] = await w.clients();
    const { id } = await confirm(A);
    const j = await claimed(id);
    await w.raw(
      sql`update confirmation_sign_jobs set lease_until = now() - interval '1 second' where id = ${j.jobId}::uuid`,
    );
    expect(await runConfirmationSign(pgx.worker, await signer(), j, now)).toBe("lease_lapsed");
  });
});
