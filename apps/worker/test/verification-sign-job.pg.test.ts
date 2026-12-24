// REAL POSTGRES: the worker's verification signing job (ADR-032 §3.6). Two tenants per case, each
// with decided verifications. The job reads verification_sign_input, signs the JWS signing input
// with the configured key, checks its own JWS with the published key, and records it; refusals and
// an unknown outcome are handled as for an action's receipt (ADR-018a §2.4, rule 5).
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import {
  type Db,
  type VerificationSignJob,
  claimVerificationSignJobs,
  verificationSignInput,
  verificationSignature,
  withOrg,
} from "@levyrail/db";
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
import {
  VERIFICATION_RECEIPT_KEYS,
  type VerificationSignHooks,
  runVerificationSign,
} from "../src/verification-sign-job.js";

const ISS = "https://api.vsignjob.example";

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  return { raw, kid, b64 };
};

describePg("verification signing job (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const key = newKey();
  const lines: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vs");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key.kid,
      key.raw,
      ISS,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signer = async (over: Partial<SigningDeps> = {}): Promise<SigningDeps> => {
    const gate = new SigningGate(
      readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: key.b64,
          LEVYRAIL_RECEIPT_SIGNING_KID: key.kid,
          LEVYRAIL_RECEIPT_ISSUER: ISS,
        },
        "production",
      ),
      (l) => lines.push(l),
    );
    await gate.refresh(pgx.worker, new Date());
    return { gate, log: (l) => lines.push(l), ...over };
  };

  /** A verification of `t`, decided VERIFIED by its read; its signing job claimed. */
  const signable = async (t: Org): Promise<VerificationSignJob> => {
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
    const mine = (await claimVerificationSignJobs(pgx.worker, 100, 60)).find(
      (j) => j.verificationId === id,
    );
    if (mine === undefined) throw new Error("no signing job was claimed for the verification");
    return mine;
  };
  const jobStatus = async (job: string) =>
    (
      await queryRows<{ status: string }>(
        pgx.admin,
        sql`select status from verification_sign_jobs where id = ${job}::uuid`,
      )
    )[0]?.status;
  const storedRows = (v: string) =>
    queryRows<{ kid: string }>(
      pgx.admin,
      sql`select kid from verification_signatures where verification_id = ${v}::uuid`,
    );
  const erase = (org: string) =>
    queryRows(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`gone-${randomUUID()}@example.test`})
                     returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${org}::uuid], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb
                       from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${org}::uuid, now(), r.id from r`,
    );
  const HEADER = `{"alg":"EdDSA","kid":"${key.kid}","typ":"levyrail-verification+jws"}`;
  const pub = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: key.raw.toString("base64url") },
    format: "jwk",
  });
  const run = (s: SigningDeps, j: VerificationSignJob, hooks?: VerificationSignHooks, db?: Db) =>
    runVerificationSign(db ?? pgx.worker, s, j, () => new Date(), hooks);

  it("signs a decided verification in each tenant: the JWS verifies with the published key, has the exact header and the 18 keys; only its org reads it", async () => {
    const [a, b] = await w.pair();
    const s = await signer();
    for (const [t, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const j = await signable(t);
      expect(await run(s, j)).toBe("signed");
      expect(await jobStatus(j.jobId)).toBe("done");
      const got = await withOrg(pgx.app, t.org, (tx) =>
        verificationSignature(tx, j.verificationId),
      );
      expect(got?.kid).toBe(key.kid);
      const [h, p, sig] = (got?.jws ?? "").split(".") as [string, string, string];
      expect(Buffer.from(h, "base64url").toString("utf8")).toBe(HEADER);
      expect(verify(null, Buffer.from(`${h}.${p}`), pub, Buffer.from(sig, "base64url"))).toBe(true);
      const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>; // prettier-ignore
      expect(Object.keys(payload).sort()).toEqual([...VERIFICATION_RECEIPT_KEYS]);
      expect(payload.iss).toBe(ISS);
      expect(payload.schema).toBe("levyrail.verification_receipt.v1");
      expect(payload.verification_id).toBe(j.verificationId);
      expect(payload.verdict).toBe("VERIFIED");
      // The other tenant's session sees none of it.
      expect(
        await withOrg(pgx.app, other.org, (tx) => verificationSignature(tx, j.verificationId)),
      ).toBeNull();
    }
    expect(lines.join("\n")).not.toContain(key.b64.slice(0, 24));
  });

  it("gate off: the job is released, nothing stored, never ended", async () => {
    const [a] = await w.pair();
    const j = await signable(a);
    const off = await signer();
    off.gate.turnOff(new Date(), "key_unusable");
    expect(await run(off, j)).toBe("released");
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
  });

  it("an erased org: the job ends without a signature; the other tenant still signs", async () => {
    const [a, b] = await w.pair();
    const ja = await signable(a);
    const jb = await signable(b);
    await erase(a.org);
    const s = await signer();
    expect(await run(s, ja)).toBe("ended_org_erased");
    expect(await jobStatus(ja.jobId)).toBe("cancelled");
    expect(await storedRows(ja.verificationId)).toEqual([]);
    expect(await run(s, jb)).toBe("signed");
    expect((await storedRows(jb.verificationId)).length).toBe(1);
  });

  it("an unsignable verification (VERIFIED with no object, LRV01): the job ends and is logged, signing stays on, the other tenant still signs", async () => {
    const [a, b] = await w.pair();
    const ja = await signable(a);
    const jb = await signable(b);
    // No object behind the verdict (triggers off: no function writes such a row in this test).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verifications set object_id = null, object_key = null where id = ${ja.verificationId}::uuid`,
      );
    });
    const s = await signer();
    expect(await run(s, ja)).toBe("ended_unsignable");
    expect(s.gate.on).toBe(true);
    expect(await jobStatus(ja.jobId)).toBe("cancelled");
    expect(await storedRows(ja.verificationId)).toEqual([]);
    expect(lines.at(-1)).toBe(
      `verification_held_for_review verification=${ja.verificationId} reason=unsignable`,
    );
    expect(await run(s, jb)).toBe("signed");
    expect((await storedRows(jb.verificationId)).length).toBe(1);
  });

  it("a garbage signature fails the self-check: nothing stored, signing off, the job released", async () => {
    const [a] = await w.pair();
    const j = await signable(a);
    const s = await signer({ sign: () => new Uint8Array(randomBytes(64)) });
    expect(await run(s, j)).toBe("self_check_failed");
    expect(s.gate.on).toBe(false);
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    expect(lines.at(-2)).toBe(
      `verification_self_check_failed verification=${j.verificationId} kid=${key.kid} reason=signature`,
    );
  });

  it("a payload with a key beyond §3.6, or a number, fails the self-check and is never stored", async () => {
    const [a] = await w.pair();
    for (const [extra, reason] of [
      [{ extra: "x" }, "key_set"],
      [{ tier: 1 }, "number"],
    ] as const) {
      const j = await signable(a);
      const s = await signer();
      const hooks: VerificationSignHooks = {
        input: async (db, claim) => ({ ...(await verificationSignInput(db, claim)), ...extra }),
      };
      expect(await run(s, j, hooks)).toBe("self_check_failed");
      expect(s.gate.on).toBe(false);
      expect(await jobStatus(j.jobId)).toBe("queued");
      expect(await storedRows(j.verificationId)).toEqual([]);
      expect(lines.some((l) => l.endsWith(`verification=${j.verificationId} kid=${key.kid} reason=${reason}`))).toBe(true); // prettier-ignore
    }
  });

  it("an unknown outcome is reconciled by a read: stored means reconciled_signed with one row; not stored and still claimed is called once more", async () => {
    const [a, b] = await w.pair();
    // Committed, then the answer was lost.
    let calls = 0;
    const lost = await signer({
      afterRecord: () => {
        calls++;
        return Promise.reject(new Error("Connection terminated unexpectedly"));
      },
    });
    const ja = await signable(a);
    expect(await run(lost, ja)).toBe("reconciled_signed");
    expect(calls).toBe(1);
    expect((await storedRows(ja.verificationId)).length).toBe(1);
    // Lost before it committed: the record (the second execute) fails once with no SQLSTATE.
    let executes = 0;
    const flaky = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (q: Parameters<Db["execute"]>[0]) => {
            if (++executes === 2)
              return Promise.reject(new Error("Connection terminated unexpectedly"));
            return target.execute(q);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const jb = await signable(b);
    expect(await run(await signer(), jb, undefined, flaky)).toBe("signed");
    // input, the lost record, the claim probe, the second record
    expect(executes).toBe(4);
    expect((await storedRows(jb.verificationId)).length).toBe(1);
    expect(await jobStatus(jb.jobId)).toBe("done");
  });

  it("an already signed verification with a new job: LRR01 ends it as done, still one row", async () => {
    const [a] = await w.pair();
    const s = await signer();
    const j = await signable(a);
    expect(await run(s, j)).toBe("signed");
    await queryRows(
      pgx.admin,
      sql`insert into verification_sign_jobs (id, org_id, verification_id, run_after)
          values (gen_random_uuid(), ${a.org}::uuid, ${j.verificationId}::uuid, now() - interval '1 second')`,
    );
    const again = (await claimVerificationSignJobs(pgx.worker, 100, 60)).find(
      (x) => x.verificationId === j.verificationId,
    );
    expect(again).toBeDefined();
    if (again === undefined) return;
    expect(await run(s, again)).toBe("ended_already_signed");
    expect(await jobStatus(again.jobId)).toBe("done");
    expect((await storedRows(j.verificationId)).length).toBe(1);
  });
});
