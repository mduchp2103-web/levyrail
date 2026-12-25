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
  type ReceiptSigningKeyRow,
  type VerificationSignClaim,
  type VerificationSignJob,
  claimVerificationSignJobs,
  listReceiptSigningKeys,
  verificationSignInput,
  verificationSignature,
  withOrg,
} from "@levyrail/db";
import { verifyReceipt, verifyVerificationReceipt } from "@levyrail/sdk";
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
import {
  SigningGate,
  type SigningKey,
  type SigningOffReason,
  readSigningConfig,
} from "../src/receipt-signing.js";
import { type VerificationSignHooks, runVerificationSign } from "../src/verification-sign-job.js";

const ISS = "https://api.vsignjob.example";
/** Exactly the keys of ADR-032 §3.6. */
const VERIFICATION_RECEIPT_KEYS = [
  "iss", "schema", "verification_id", "type", "provider", "object_sha256", "since", "since_by",
  "expected_sha256", "verdict", "code", "checks", "matched_by", "failed", "external_sha256",
  "duplicate_of", "rechecks_of", "tier",
].sort(); // prettier-ignore
/** The issuer of the key the LRR04 case revokes: its own, so no other case's key changes. */
const ISS2 = "https://api2.vsignjob.example";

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
  const key2 = newKey();
  const lines: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vs");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key.kid,
      key.raw,
      ISS,
    ]);
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key2.kid,
      key2.raw,
      ISS2,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const config = (k: ReturnType<typeof newKey>, iss: string) =>
    readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
        LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
        LEVYRAIL_RECEIPT_ISSUER: iss,
      },
      "production",
    );
  const signer = async (
    over: Partial<SigningDeps> = {},
    k = key,
    iss = ISS,
  ): Promise<SigningDeps> => {
    const gate = new SigningGate(config(k, iss), (l) => lines.push(l));
    await gate.refresh(pgx.worker, new Date());
    expect(gate.on).toBe(true);
    return { gate, log: (l) => lines.push(l), ...over };
  };
  /** Ends the lease of a claimed signing job (triggers off: only the clock would do it). */
  const expireSign = (job: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_sign_jobs set lease_until = now() - interval '1 second'
             where id = ${job}::uuid and status = 'claimed'`,
      );
    });
  /** `db` whose `n`-th execute runs `before` first, then fails with no SQLSTATE when `lost`. */
  const flakyAt = (plan: Record<number, { before?: () => Promise<unknown>; lost: boolean }>) => {
    let executes = 0;
    const db = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (q: Parameters<Db["execute"]>[0]) => {
            const step = plan[++executes];
            await step?.before?.();
            if (step?.lost === true) throw new Error("Connection terminated unexpectedly");
            return target.execute(q);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    return { db, executes: () => executes };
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
  const run = (
    s: SigningDeps,
    j: VerificationSignJob,
    hooks?: VerificationSignHooks,
    db?: Db,
    now: () => Date = () => new Date(),
  ) => runVerificationSign(db ?? pgx.worker, s, j, now, hooks);
  /** Tenant b's job was not touched: still claimed, nothing stored; a working signer signs it. */
  const untouchedThenSigned = async (jb: VerificationSignJob) => {
    expect(await jobStatus(jb.jobId)).toBe("claimed");
    expect(await storedRows(jb.verificationId)).toEqual([]);
    expect(await run(await signer(), jb)).toBe("signed");
    expect(await jobStatus(jb.jobId)).toBe("done");
  };

  it("a claim gone before the input is read (#2358): the run leaves the job, never throws; one signature, in each tenant", async () => {
    const [a, b] = await w.pair();
    const s = await signer();
    for (const t of [a, b]) {
      const j = await signable(t);
      // another run of the same job signs it and ends the job before this one reads its input
      expect(await run(s, j)).toBe("signed");
      expect(await jobStatus(j.jobId)).toBe("done");
      expect(await run(s, j)).toBe("unknown_left");
      expect(lines.at(-1)).toBe(
        `verification_claim_gone verification=${j.verificationId} step=input`,
      );
      expect(await jobStatus(j.jobId)).toBe("done");
      expect(await storedRows(j.verificationId)).toHaveLength(1);
    }
  });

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

  it("gate off: the job is released, nothing stored, never ended; tenant b's job is untouched", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const off = await signer();
    off.gate.turnOff(new Date(), "key_unusable");
    expect(await run(off, j)).toBe("released");
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    await untouchedThenSigned(jb);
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

  it("a garbage signature fails the self-check: nothing stored, signing off, the job released; tenant b's job is untouched", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const s = await signer({ sign: () => new Uint8Array(randomBytes(64)) });
    expect(await run(s, j)).toBe("self_check_failed");
    expect(s.gate.on).toBe(false);
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    expect(lines.at(-2)).toBe(
      `verification_self_check_failed verification=${j.verificationId} kid=${key.kid} reason=invalid_signature`,
    );
    await untouchedThenSigned(jb);
  });

  it("a payload with a key beyond §3.6, or a number, is held for review: never stored, only this job waits, signing stays on; tenant b signs", async () => {
    const [a, b] = await w.pair();
    const jb = await signable(b);
    for (const extra of [{ extra: "x" }, { tier: 1 }]) {
      const j = await signable(a);
      const s = await signer();
      const hooks: VerificationSignHooks = {
        input: async (db, claim) => ({ ...(await verificationSignInput(db, claim)), ...extra }),
      };
      expect(await run(s, j, hooks)).toBe("held_payload_malformed");
      expect(s.gate.on).toBe(true);
      expect(await jobStatus(j.jobId)).toBe("queued");
      expect(await storedRows(j.verificationId)).toEqual([]);
      expect(lines.some((l) => l.endsWith(`verification=${j.verificationId} kid=${key.kid} reason=payload_malformed`))).toBe(true); // prettier-ignore
    }
    // Reason codes only: no payload value reaches the log.
    expect(lines.join("\n")).not.toContain('"extra"');
    await untouchedThenSigned(jb);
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

  it("an already signed verification with a new job: LRR01 ends it as done, still one row; tenant b signs normally", async () => {
    const [a, b] = await w.pair();
    const s = await signer();
    const j = await signable(a);
    const jb = await signable(b);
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
    expect(await run(s, jb)).toBe("signed");
    expect(await jobStatus(jb.jobId)).toBe("done");
    expect((await storedRows(jb.verificationId)).length).toBe(1);
  });

  it("content changed between the read and the record (LRR03): released for a fresh read, nothing stored, signing stays on; tenant b signs", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const s = await signer();
    const hooks: VerificationSignHooks = {
      input: async (db, claim) => ({ ...(await verificationSignInput(db, claim)), tier: "full" }), // prettier-ignore
    };
    expect(await run(s, j, hooks)).toBe("released_content_changed");
    expect(s.gate.on).toBe(true);
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    expect(lines.at(-1)).toBe(
      `verification_content_changed verification=${j.verificationId} kid=${key.kid}`,
    );
    expect(await run(s, jb)).toBe("signed");
  });

  it("a key revoked between the read and the record (LRR04): signing turns off, the job is released, nothing stored; tenant b's job is untouched", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const s = await signer({}, key2, ISS2);
    const hooks: VerificationSignHooks = {
      input: async (db, claim) => {
        const input = await verificationSignInput(db, claim);
        await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [key2.kid]);
        return input;
      },
    };
    expect(await run(s, j, hooks)).toBe("released");
    expect(s.gate.on).toBe(false);
    expect(lines.at(-1)).toBe(`receipt_signing_unavailable kid=${key2.kid} reason=key_unusable`);
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    await untouchedThenSigned(jb);
  });

  it("the gate's key is not among the published keys: signing turns off (key_not_found), the job is released; tenant b's job is untouched", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const unpublished = config(newKey(), ISS);
    if (unpublished.state !== "configured") throw new Error("test key not configured");
    // The real gate would not turn on for an unpublished key; this one says it is on.
    const reasons: SigningOffReason[] = [];
    const k: SigningKey = unpublished.key;
    const gate = {
      on: true,
      key: k,
      turnOff(_now: Date, reason: SigningOffReason) {
        reasons.push(reason);
        this.on = false;
      },
    };
    const s: SigningDeps = { gate: gate as unknown as SigningGate, log: (l) => lines.push(l) };
    expect(await run(s, j)).toBe("released");
    expect(reasons).toEqual(["key_not_found"]);
    expect(await jobStatus(j.jobId)).toBe("queued");
    expect(await storedRows(j.verificationId)).toEqual([]);
    await untouchedThenSigned(jb);
  });

  it("the self-check holds a wrong header, schema or verification id for review: never stored, only this job waits, signing stays on; tenant b signs", async () => {
    const [a, b] = await w.pair();
    const other = randomUUID();
    const withInput =
      (over: Record<string, unknown>) => async (db: Db, c: VerificationSignClaim) => ({
        ...(await verificationSignInput(db, c)),
        ...over,
      });
    const cases: VerificationSignHooks[] = [
      { header: (kid) => `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-receipt+jws"}` },
      { input: withInput({ schema: "levyrail.receipt.v1" }) },
      { input: withInput({ verification_id: other }) },
    ];
    for (const hooks of cases) {
      const j = await signable(a);
      const jb = await signable(b);
      const s = await signer();
      expect(await run(s, j, hooks)).toBe("held_payload_malformed");
      expect(s.gate.on).toBe(true);
      expect(await jobStatus(j.jobId)).toBe("queued");
      expect(await storedRows(j.verificationId)).toEqual([]);
      expect(lines).toContain(
        `verification_held_for_review verification=${j.verificationId} kid=${key.kid} reason=payload_malformed`,
      );
      await untouchedThenSigned(jb);
    }
  });

  it("an unknown outcome and the claim gone: left (unknown_left), never called again, nothing stored", async () => {
    const [a, b] = await w.pair();
    // The record's answer is lost and the lease ends before the probe: not stored, not ours.
    const ja = await signable(a);
    const one = flakyAt({ 2: { before: () => expireSign(ja.jobId), lost: true } });
    expect(await run(await signer(), ja, undefined, one.db)).toBe("unknown_left");
    // input, the lost record, the claim probe (55P03)
    expect(one.executes()).toBe(3);
    expect(await storedRows(ja.verificationId)).toEqual([]);
    expect(await jobStatus(ja.jobId)).toBe("claimed");
    // The first answer is lost, the probe finds the claim live, the second record finds it gone
    // (55P03): read back once more, then left.
    const jb = await signable(b);
    const two = flakyAt({
      2: { lost: true },
      4: { before: () => expireSign(jb.jobId), lost: false },
    });
    expect(await run(await signer(), jb, undefined, two.db)).toBe("unknown_left");
    // input, the lost record, the probe, the second record (55P03), the probe (55P03)
    expect(two.executes()).toBe(5);
    expect(await storedRows(jb.verificationId)).toEqual([]);
    expect(await jobStatus(jb.jobId)).toBe("claimed");
  });

  it("a lapsed lease: the job is left untouched (lease_lapsed), nothing recorded; a release under a lost claim reports unknown_left", async () => {
    const [a, b] = await w.pair();
    const j = await signable(a);
    const jb = await signable(b);
    const s = await signer();
    const late = () => new Date(j.leaseUntil.getTime() + 1);
    expect(await run(s, j, undefined, undefined, late)).toBe("lease_lapsed");
    expect(s.gate.on).toBe(true);
    expect(await jobStatus(j.jobId)).toBe("claimed");
    expect(await storedRows(j.verificationId)).toEqual([]);
    // Lapsed between the read and the record: still not recorded.
    let reads = 0;
    const lapsesAfterRead = () => new Date(reads++ === 0 ? 0 : j.leaseUntil.getTime() + 1);
    expect(await run(s, j, undefined, undefined, lapsesAfterRead)).toBe("lease_lapsed");
    expect(reads).toBe(2);
    expect(await storedRows(j.verificationId)).toEqual([]);
    // The worker's clock says live but the database's lease ended: release changes nothing.
    await expireSign(jb.jobId);
    const off = await signer();
    off.gate.turnOff(new Date(), "key_unusable");
    expect(await run(off, jb)).toBe("unknown_left");
    expect(await jobStatus(jb.jobId)).toBe("claimed");
  });

  it("a signature, key or issuer verdict from the injected verifier is never stored: signing off, released", async () => {
    const [a, b] = await w.pair();
    const jb = await signable(b);
    for (const result of [
      "wrong_issuer",
      "valid_key_retired",
      "key_revoked",
      "unknown_kid",
      "invalid_signature",
    ] as const) {
      const j = await signable(a);
      const s = await signer({
        verifyVerification: () => Promise.resolve({ result, kid: key.kid }),
      });
      expect(await run(s, j)).toBe("self_check_failed");
      expect(s.gate.on).toBe(false);
      expect(await jobStatus(j.jobId)).toBe("queued");
      expect(await storedRows(j.verificationId)).toEqual([]);
      expect(lines.at(-2)).toBe(
        `verification_self_check_failed verification=${j.verificationId} kid=${key.kid} reason=${result}`,
      );
    }
    await untouchedThenSigned(jb);
  });

  it("end to end, two orgs: each stored JWS is valid for its own verification with the published key set, malformed for the other org's, and malformed to the action-receipt verifier", async () => {
    const [a, b] = await w.pair();
    const s = await signer();
    const ja = await signable(a);
    const jb = await signable(b);
    expect(await run(s, ja)).toBe("signed");
    expect(await run(s, jb)).toBe("signed");
    const jwsOf = async (org: string, v: string) => {
      const got = await withOrg(pgx.app, org, (tx) => verificationSignature(tx, v));
      if (got === null) throw new Error("no signature stored");
      return got.jws;
    };
    const jwsA = await jwsOf(a.org, ja.verificationId);
    const jwsB = await jwsOf(b.org, jb.verificationId);
    // The key set as GET /.well-known/levyrail-receipt-keys.json serves it (receipt-keys.ts).
    const jwk = (k: ReceiptSigningKeyRow) => ({
      kty: "OKP",
      crv: k.crv,
      alg: k.alg,
      use: "sig",
      kid: k.kid,
      x: Buffer.from(k.publicKey).toString("base64url"),
      status: k.status,
      created_at: k.createdAt.toISOString(),
      activated_at: k.activatedAt.toISOString(),
      retired_at: k.retiredAt?.toISOString() ?? null,
      revoked_at: k.revokedAt?.toISOString() ?? null,
      untrusted_from: null,
    });
    const jwks = { issuer: ISS, keys: (await listReceiptSigningKeys(pgx.app, ISS)).map(jwk) };
    expect(jwks.keys.map((k) => k.kid)).toEqual([key.kid]);
    const check = (jws: string, id: string) =>
      verifyVerificationReceipt(jws, jwks, { expectedIssuer: ISS, expectedVerificationId: id });
    for (const [jws, own, other] of [
      [jwsA, ja.verificationId, jb.verificationId],
      [jwsB, jb.verificationId, ja.verificationId],
    ] as const) {
      const mine = await check(jws, own);
      expect(mine.result).toBe("valid");
      expect(mine.kid).toBe(key.kid);
      expect(mine.payload?.verification_id).toBe(own);
      expect(mine.payload?.iss).toBe(ISS);
      // Shown in place of the other org's verification: refused.
      const theirs = await check(jws, other);
      expect(theirs.result).toBe("malformed");
      expect(theirs.payload).toBeUndefined();
      // Never an action's receipt.
      expect((await verifyReceipt(jws, jwks, { expectedIssuer: ISS })).result).toBe("malformed");
    }
    // Under another issuer the same JWS is not trusted.
    expect((await verifyVerificationReceipt(jwsA, jwks, { expectedVerificationId: ja.verificationId })).result).toBe("wrong_issuer"); // prettier-ignore
  });
});
