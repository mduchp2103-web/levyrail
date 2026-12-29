// REAL POSTGRES, independent tester (C10): the worker's verification signing job (ADR-032 §3.6)
// under attack. C1's files pin each outcome of one job. Here: sixteen decided verifications of two
// tenants signed by four passes at once (each exactly once, each JWS valid for its own id); one job
// run twice at the same moment (one row, never two); a key retired between the read and the
// record (the job waits, nothing is stored, a signer with the new key signs it); and every log
// line of every outcome is held to one grammar of words, ids and reason codes, so no payload, JWS,
// claim token, private key or object id can be in a log.
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  type VerificationSignJob,
  claimVerificationSignJobs,
  verificationSignature,
  withOrg,
} from "@levyrail/db";
import { verifyVerificationReceipt } from "@levyrail/sdk";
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
import { runVerificationSign, runVerificationSignPass } from "../src/verification-sign-job.js";

const ISS = "https://api.vsignattack.example";
/** The new key's own issuer: a second key of one issuer waits 24 hours to activate (0114). */
const ISS2 = "https://api2.vsignattack.example";
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  return { raw, kid, b64 };
};
const reads = [
  { check: "title", result: "pass", code: null, evidence: { title_sha256: "x" }, checked_at: "2026-12-24T12:00:03.120Z" },
  { check: "page_found", result: "pass", code: null, evidence: { title_sha256: "x" }, checked_at: "2026-12-24T12:00:03.120Z" },
]; // prettier-ignore

describePg("the verification signing job under attack (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const lines: string[] = [];
  const keyA = newKey();
  const keyB = newKey();

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vx");
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      keyA.kid,
      keyA.raw,
      ISS,
    ]);
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      keyB.kid,
      keyB.raw,
      ISS2,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const signer = async (k = keyA, over: Partial<SigningDeps> = {}): Promise<SigningDeps> => {
    const iss = k === keyB ? ISS2 : ISS;
    const cfg = readSigningConfig(
      {
        LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
        LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
        LEVYRAIL_RECEIPT_ISSUER: iss,
      },
      "production",
    );
    const gate = new SigningGate(cfg, (l) => lines.push(l));
    await gate.refresh(pgx.worker, new Date());
    expect(gate.on).toBe(true);
    return { gate, log: (l) => lines.push(l), ...over };
  };
  /** A verification of `t` decided VERIFIED by its read; its signing job is queued, not claimed. */
  const decide = async (t: Org): Promise<string> => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads)}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    return id;
  };
  const rowsOf = (v: string) =>
    queryRows<{ kid: string }>(
      pgx.admin,
      sql`select kid from verification_signatures where verification_id = ${v}::uuid`,
    );
  const jwksOf = (k = keyA) => ({
    issuer: ISS,
    keys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        alg: "EdDSA",
        kid: k.kid,
        x: k.raw.toString("base64url"),
        status: "active",
      },
    ],
  });
  const stored = (t: Org, id: string) =>
    withOrg(pgx.app, t.org, (tx) => verificationSignature(tx, id));

  it("four passes at once sign sixteen verifications of two tenants: each exactly once, each valid for its own id only", async () => {
    const [a, b] = await w.pair();
    const ids: Array<[Org, string]> = [];
    for (let i = 0; i < 8; i += 1) ids.push([a, await decide(a)], [b, await decide(b)]);
    const s = await signer();
    const errors: unknown[] = [];
    const counts = await Promise.all(
      Array.from({ length: 4 }, () =>
        runVerificationSignPass(
          { db: pgx.worker, signing: s, now: () => new Date() },
          60,
          100,
          (e) => errors.push(e),
        ),
      ),
    );
    expect(errors).toEqual([]);
    expect(counts.reduce((x, y) => x + y, 0)).toBe(16); // each job claimed by one pass only
    const jwss = new Map<string, string>();
    for (const [t, id] of ids) {
      expect(await rowsOf(id)).toHaveLength(1);
      const sig = await stored(t, id);
      expect(sig).not.toBeNull();
      const jws = sig?.jws ?? "";
      expect(
        (await verifyVerificationReceipt(jws, jwksOf(), { expectedIssuer: ISS, expectedVerificationId: id })).result,
      ).toBe("valid"); // prettier-ignore
      jwss.set(id, jws);
    }
    // not one of them is valid for another verification
    const [first, second] = ids.map(([, id]) => id);
    expect(
      (await verifyVerificationReceipt(jwss.get(first ?? "") ?? "", jwksOf(), { expectedIssuer: ISS, expectedVerificationId: second ?? "" })).result,
    ).toBe("malformed"); // prettier-ignore
    // the other tenant never reads it
    expect(
      await withOrg(pgx.app, b.org, (tx) => verificationSignature(tx, ids[0]?.[1] ?? "")),
    ).toBeNull();
    // a pass after this finds nothing to do
    expect(
      await runVerificationSignPass({ db: pgx.worker, signing: s, now: () => new Date() }, 60, 100, () => undefined),
    ).toBe(0); // prettier-ignore
  });

  it("one job run twice at the same moment stores one signature, never two", async () => {
    const [a] = await w.pair();
    const id = await decide(a);
    const job = (await claimVerificationSignJobs(pgx.worker, 100, 60)).find(
      (j) => j.verificationId === id,
    );
    expect(job).toBeDefined();
    const s = await signer();
    const outcomes = await Promise.all([
      runVerificationSign(pgx.worker, s, job as VerificationSignJob, () => new Date()),
      runVerificationSign(pgx.worker, s, job as VerificationSignJob, () => new Date()),
      runVerificationSign(pgx.worker, s, job as VerificationSignJob, () => new Date()),
    ]); // prettier-ignore
    expect(outcomes.filter((o) => o === "signed")).toHaveLength(1);
    for (const o of outcomes.filter((x) => x !== "signed"))
      expect([
        "ended_already_signed",
        "reconciled_signed",
        "unknown_left",
        "lease_lapsed",
      ]).toContain(o);
    expect(await rowsOf(id)).toHaveLength(1);
    const jws = (await stored(a, id))?.jws ?? "";
    expect(
      (await verifyVerificationReceipt(jws, jwksOf(), { expectedIssuer: ISS, expectedVerificationId: id })).result,
    ).toBe("valid"); // prettier-ignore
  });

  it("a key retired between the read and the record: the job waits, nothing is stored, a signer with the new key signs it", async () => {
    const [a, b] = await w.pair();
    const ida = await decide(a);
    const idb = await decide(b);
    const jobs = await claimVerificationSignJobs(pgx.worker, 100, 60);
    const ja = jobs.find((j) => j.verificationId === ida) as VerificationSignJob;
    const jb = jobs.find((j) => j.verificationId === idb) as VerificationSignJob;
    // the new key (its own issuer) is already published; the old one retires, as a rotation does
    const old = await signer(keyA);
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [keyA.kid]);
    const o = await runVerificationSign(pgx.worker, old, ja, () => new Date());
    expect(o).toBe("released");
    expect(await rowsOf(ida)).toEqual([]);
    expect(old.gate.on).toBe(false); // the old signer stops; it does not keep trying
    // the other tenant's job is untouched by that
    expect(await rowsOf(idb)).toEqual([]);
    const next = await signer(keyB);
    expect(await runVerificationSign(pgx.worker, next, jb, () => new Date())).toBe("signed");
    expect((await rowsOf(idb))[0]?.kid).toBe(keyB.kid);
  });

  it("every log line of every outcome is words, ids and reason codes: no payload, JWS, token, key or object id", async () => {
    // lines of the whole file so far, and one more round of the outcomes C1 pins one by one
    const [a, b] = await w.pair();
    const ida = await decide(a);
    const idb = await decide(b);
    const jobs = await claimVerificationSignJobs(pgx.worker, 100, 60);
    const ja = jobs.find((j) => j.verificationId === ida) as VerificationSignJob;
    const jb = jobs.find((j) => j.verificationId === idb) as VerificationSignJob;
    const s = await signer(keyB);
    s.gate.turnOff(new Date(), "key_unusable"); // off: released and logged
    await runVerificationSign(pgx.worker, s, ja, () => new Date());
    const on = await signer(keyB, {
      sign: () => new Uint8Array(64), // a garbage signature: the self-check refuses it
    });
    await runVerificationSign(pgx.worker, on, jb, () => new Date());
    // an unsignable verification (VERIFIED with no object behind it) and an erased org's job
    const [c, d] = await w.pair();
    const { id: idc } = await w.create(c);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set object_id = null where id = ${idc}::uuid`);
    });
    const jobc = (await w.claim()).find((r) => r.verification_id === idc);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${jobc?.job_id}::uuid, ${jobc?.claim_token}::uuid,
            ${JSON.stringify(reads)}::jsonb, 'VERIFIED', null, null, 'search', null)`,
    );
    const idd = await decide(d);
    const more = await claimVerificationSignJobs(pgx.worker, 100, 60);
    const jc = more.find((j) => j.verificationId === idc) as VerificationSignJob;
    const jd = more.find((j) => j.verificationId === idd) as VerificationSignJob;
    await queryRows(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`gone-${idd}@example.test`})
                     returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${d.org}::uuid], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb
                       from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${d.org}::uuid, now(), r.id from r`,
    );
    const live = await signer(keyB);
    expect(await runVerificationSign(pgx.worker, live, jc, () => new Date())).toBe(
      "ended_unsignable",
    );
    expect(await runVerificationSign(pgx.worker, live, jd, () => new Date())).toBe(
      "ended_org_erased",
    );
    expect(lines.length).toBeGreaterThan(0);
    const forbidden = [
      ja.claimToken,
      jb.claimToken,
      jc.claimToken,
      jd.claimToken,
      keyA.b64,
      keyB.b64,
      "obj-1",
      "eyJ",
      "levyrail.verification_receipt",
      "title_sha256",
      "a".repeat(64),
      "Bearer",
    ];
    const grammar = /^[A-Za-z0-9_ =:.\-/]{1,300}$/;
    for (const line of lines) {
      expect(line, line).toMatch(grammar);
      for (const f of forbidden) expect(line, f).not.toContain(f);
      // a base64url run as long as a JWS segment, or a 64-hex string, is never in a line
      expect(line).not.toMatch(/[A-Za-z0-9_-]{60,}/);
      expect(line).not.toMatch(/[0-9a-f]{64}/);
    }
  });
});
