// REAL POSTGRES: the worker's signing job (ADR-018a §2.5; §4 tests 3 and 5). Tenants A and B,
// each with its own site. The job reads receipt_sign_input, signs the JWS signing input with the
// configured key, verifies its own JWS with the published key, and records it; refusals and an
// unknown outcome are handled as §2.4 and rule 5 say.
import { createHash, sign as edSign, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  type ClaimedJob,
  type Db,
  ReceiptSignRefused,
  ReceiptSignerDbError,
  claimJobs,
  cmsDrafts,
  jobs,
  deferSigningJob,
  listReceiptSignatures,
  recordReceiptSignature,
  withOrg,
} from "@levyrail/db";
import { canonicalBytes, verifyReceipt } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  T0,
  action,
  authorize,
  move,
  queue,
  workflow,
} from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { type SigningDeps, runReceiptSign } from "../src/receipt-sign-job.js";
import { SIGNING_RECHECK_MS, SigningGate, readSigningConfig } from "../src/receipt-signing.js";
import { kindsFor } from "../src/run.js";

/**
 * Counts the record function's calls and the stored-signature reads (rule 5: how many times the
 * job called, and whether it read back), and can make the next record calls fail as given.
 */
const spy = vi.hoisted(() => ({ record: 0, list: 0, fail: [] as Error[] }));
vi.mock("@levyrail/db", async (importOriginal) => {
  const m = await importOriginal<typeof import("@levyrail/db")>();
  return {
    ...m,
    recordReceiptSignature: (...a: Parameters<typeof m.recordReceiptSignature>) => {
      spy.record++;
      const f = spy.fail.shift();
      return f === undefined ? m.recordReceiptSignature(...a) : Promise.reject(f);
    },
    listReceiptSignatures: (...a: Parameters<typeof m.listReceiptSignatures>) => {
      spy.list++;
      return m.listReceiptSignatures(...a);
    },
  };
});
/** Calls made by `run`: record calls and stored-signature reads. */
const counted = async <T>(run: () => Promise<T>) => {
  const [r0, l0] = [spy.record, spy.list];
  let result: T | Error;
  try {
    result = await run();
  } catch (e) {
    result = e as Error;
  }
  return { result, record: spy.record - r0, list: spy.list - l0 };
};
const noSqlstate = () => new Error("TEST-ONLY simulated lost connection");

type K = "A" | "B" | "C" | "D";
const ISS = "https://api.signjob.example";

const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  const b64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  return { raw, kid, b64 };
};

describePg("receipt signing job (real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const key = newKey();
  let n = 0;
  const lines: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 24 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(700 + i),
        })),
      );
      ten[k] = t;
    }
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key.kid,
      key.raw,
      ISS,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A fresh gate for this key, checked against its row. */
  const signer = async (
    over: Partial<SigningDeps> = {},
    k: { b64: string; kid: string } = key,
  ): Promise<SigningDeps> => {
    const gate = new SigningGate(
      readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: k.b64,
          LEVYRAIL_RECEIPT_SIGNING_KID: k.kid,
          LEVYRAIL_RECEIPT_ISSUER: ISS,
        },
        "production",
      ),
      (l) => lines.push(l),
    );
    await gate.refresh(pgx.worker, new Date());
    return { gate, log: (l) => lines.push(l), ...over };
  };
  const succeeded = async (k: K) => {
    const t = ten[k];
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `s${String(n)}`));
    await withOrg(pgx.app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) => queue(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) =>
      move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
    );
    await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    return a.id;
  };
  const claimOf = async (
    actionId: string,
    kind?: "receipt_sign" | "receipt_resign",
  ): Promise<ClaimedJob> => {
    // run_after is the database clock at enqueue: claim a little ahead of this process's clock.
    const got = await claimJobs(pgx.worker, new Date(Date.now() + 2000), 600, 100, [
      "receipt_sign",
      "receipt_resign",
    ]);
    const mine = got.find(
      (j) => j.actionId === actionId && (kind === undefined || j.kind === kind),
    );
    if (mine === undefined) throw new Error("no signing job was claimed for the action");
    return mine;
  };
  /** Records `checks` read-back checks, the first `unknowns` of them with result unknown. */
  const verify = async (k: K, actionId: string, checks = 1, unknowns = 0) => {
    const t = ten[k];
    const [j] = await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    const { recordVerification } = await import("@levyrail/db");
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        Array.from({ length: checks }, (_, i) => ({
          check: "rest_readback",
          result: i < unknowns ? ("unknown" as const) : ("pass" as const),
          evidence: { status: "publish" },
          checkedAt: new Date(T0.getTime() + 1000 + i),
        })),
        new Date(T0.getTime() + 2000),
      ),
    );
  };
  const stored = (k: K, actionId: string) =>
    withOrg(pgx.app, ten[k].org, (tx) => listReceiptSignatures(tx, actionId));
  const jwks = {
    issuer: ISS,
    keys: [
      {
        kty: "OKP",
        crv: "Ed25519",
        alg: "EdDSA",
        kid: key.kid,
        x: key.raw.toString("base64url"),
        status: "active",
      },
    ],
  };
  const header = Buffer.from(
    `{"alg":"EdDSA","kid":"${key.kid}","typ":"levyrail-receipt+jws"}`,
  ).toString("base64url");
  const jwsOf = (r: { payload: Uint8Array; signature: Uint8Array }) =>
    `${header}.${Buffer.from(r.payload).toString("base64url")}.${Buffer.from(r.signature).toString("base64url")}`;
  const jobRow = async (id: string) =>
    (
      await queryRows<{ status: string; run_after: string }>(
        pgx.admin,
        sql`select status, run_after from jobs where id = ${id}::uuid`,
      )
    )[0];

  /** A job inserted as the migration's triggers would queue it (the API never writes jobs). */
  const queueJob = (k: K, actionId: string, kind: "receipt_sign" | "receipt_resign") =>
    pgx.admin.insert(jobs).values({
      orgId: ten[k].org,
      kind,
      actionId,
      runAfter: new Date(Date.now() - 1000),
    });
  /** The worker's db, with `before` run ahead of its n-th transaction (the record is the 2nd). */
  const beforeTx = (nth: number, before: () => Promise<void>) => {
    let txs = 0;
    return new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (fn: (tx: Db) => Promise<unknown>) => {
            if (++txs === nth) await before();
            return target.transaction(fn);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
  };

  it("a claim gone before the input is read (#2358): the run leaves the job, never throws; one signature, in each tenant", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const j = await claimOf(a);
      // another run of the same job signs it and ends the job before this one reads its input
      expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("signed");
      expect((await jobRow(j.jobId))?.status).toBe("done");
      expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("unknown_left");
      expect(lines.at(-1)).toBe(`receipt_claim_gone action=${a} step=input`);
      expect((await jobRow(j.jobId))?.status).toBe("done");
      expect(await stored(k, a)).toHaveLength(1);
    }
  });

  it("signs version 1 in each tenant, a verifiable JWS of that action; a change signs version 2; a repeat signs nothing", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      expect(await runReceiptSign(pgx.worker, s, await claimOf(a), () => new Date())).toBe(
        "signed",
      );
      const [r1] = await stored(k, a);
      expect(r1?.receiptVersion).toBe(1);
      const v1 = await verifyReceipt(
        jwsOf(r1 ?? { payload: new Uint8Array(), signature: new Uint8Array() }),
        jwks,
        { expectedIssuer: ISS },
      );
      expect(v1.result).toBe("valid");
      expect(v1.payload?.action_id).toBe(a);
      // The other tenant's session sees none of it.
      expect(await stored(k === "A" ? "B" : "A", a)).toEqual([]);
      await verify(k, a);
      expect(await runReceiptSign(pgx.worker, s, await claimOf(a), () => new Date())).toBe(
        "signed",
      );
      const rows = await stored(k, a);
      expect(rows.map((r) => r.receiptVersion)).toEqual([2, 1]);
      // The same content again: nothing to sign, the job ends.
      await pgx.admin.insert(jobs).values({
        orgId: ten[k].org,
        kind: "receipt_sign",
        actionId: a,
        runAfter: new Date(Date.now() - 1000),
      });
      const again = await claimOf(a);
      expect(await runReceiptSign(pgx.worker, s, again, () => new Date())).toBe("nothing_to_sign");
      expect((await jobRow(again.jobId))?.status).toBe("done");
      expect((await stored(k, a)).length).toBe(2);
    }
  });

  it("a garbage signature is never recorded: signing turns off, the job is deferred, signing jobs are no longer claimed", async () => {
    const s = await signer({ sign: () => new Uint8Array(randomBytes(64)) });
    const a = await succeeded("A");
    const j = await claimOf(a);
    expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("self_verify_failed");
    expect(await stored("A", a)).toEqual([]);
    expect(s.gate.on).toBe(false);
    expect((await jobRow(j.jobId))?.status).toBe("queued");
    expect(kindsFor({ signing: s } as never)).not.toContain("receipt_sign");
    // The key's row is fine, so a re-read would turn it on again: it stays off until restart.
    expect(await s.gate.refresh(pgx.worker, new Date(Date.now() + 2 * SIGNING_RECHECK_MS))).toBe(
      false,
    );
    expect(lines.at(-1)).toBe(
      `receipt_signing_unavailable kid=${key.kid} reason=self_verify_failed`,
    );
    expect(lines.join("\n")).not.toContain(key.b64.slice(0, 24));
  });

  it("an unknown outcome is reconciled by a read: stored means done, never a second call; not stored and still claimed is called once more", async () => {
    // Committed, then the answer was lost.
    let calls = 0;
    const lost = await signer({
      afterRecord: () => {
        calls++;
        return Promise.reject(new Error("Connection terminated unexpectedly"));
      },
    });
    const a = await succeeded("B");
    expect(await runReceiptSign(pgx.worker, lost, await claimOf(a), () => new Date())).toBe(
      "reconciled_signed",
    );
    expect(calls).toBe(1);
    expect((await stored("B", a)).map((r) => r.receiptVersion)).toEqual([1]);
    // Lost before it committed: the second transaction (the record) fails once with no SQLSTATE.
    let txs = 0;
    const flaky = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (fn: (tx: Db) => Promise<unknown>) => {
            if (++txs === 2) return Promise.reject(new Error("Connection terminated unexpectedly"));
            return target.transaction(fn);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const b = await succeeded("B");
    expect(await runReceiptSign(flaky, await signer(), await claimOf(b), () => new Date())).toBe(
      "signed",
    );
    expect((await stored("B", b)).map((r) => r.receiptVersion)).toEqual([1]);
    // The claim gone (55P03): the same signature was stored under this claim by a call whose
    // answer never came back, so the record is refused with "claim gone". That is read back, and
    // the stored row is found: done, not an error that would leave the job to be signed again.
    const c = await succeeded("A");
    const cj = await claimOf(c);
    let signed: { payload: Uint8Array; sig: Uint8Array } | null = null;
    const keepBytes = await signer({
      sign: (k, input) => {
        const sig = new Uint8Array(edSign(null, input, k.privateKey));
        const part = Buffer.from(input).toString().split(".")[1] ?? "";
        signed = { payload: new Uint8Array(Buffer.from(part, "base64url")), sig };
        return sig;
      },
    });
    let earlier = 0;
    let txc = 0;
    const storedFirst = new Proxy(pgx.worker, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (fn: (tx: Db) => Promise<unknown>) => {
            // The second transaction is the record: the same bytes are stored under this claim
            // first, as by a call whose answer was lost.
            if (++txc === 2 && signed !== null) {
              const { payload, sig } = signed;
              await withOrg(pgx.worker, ten.A.org, (tx) =>
                recordReceiptSignature(
                  tx,
                  { jobId: cj.jobId, claimToken: cj.claimToken },
                  {
                    payload,
                    payloadSha256: new Uint8Array(createHash("sha256").update(payload).digest()),
                    kid: key.kid,
                    signature: sig,
                    now: new Date(),
                  },
                ),
              );
              earlier++;
            }
            return target.transaction(fn);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(await runReceiptSign(storedFirst, keepBytes, cj, () => new Date())).toBe(
      "reconciled_signed",
    );
    expect(earlier).toBe(1);
    expect((await stored("A", c)).map((r) => r.receiptVersion)).toEqual([1]);
  });

  it("another key of the issuer signs the same version (sign and re-sign jobs); a re-sign of moved content ends in drift, logged; each tenant its own", async () => {
    // A second key of the same issuer, active at once (set up as an operator would after the
    // 24-hour wait; add_receipt_signing_key would hold it back a day).
    const k2 = newKey();
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(
        `insert into receipt_signing_keys (kid, alg, crv, public_key, issuer, created_at, activated_at)
         values ($1, 'EdDSA', 'Ed25519', $2, $3, now() - interval '2 days', now() - interval '1 day')`,
        [k2.kid, k2.raw, ISS],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    const s1 = await signer();
    const s2 = await signer({}, k2);
    expect(s2.gate.on).toBe(true);
    for (const k of ["A", "B"] as const) {
      // A sign job whose content is already signed by the other kid: the same version.
      const a = await succeeded(k);
      expect(await runReceiptSign(pgx.worker, s1, await claimOf(a), () => new Date())).toBe(
        "signed",
      );
      await queueJob(k, a, "receipt_sign");
      expect(await runReceiptSign(pgx.worker, s2, await claimOf(a), () => new Date())).toBe(
        "signed",
      );
      expect(
        (await stored(k, a)).map((r) => `${String(r.receiptVersion)} ${r.kid}`).sort(),
      ).toEqual([`1 ${k2.kid}`, `1 ${key.kid}`].sort());
      // A re-sign job, equal bytes: the same version again, by the key not yet there.
      const b = await succeeded(k);
      expect(await runReceiptSign(pgx.worker, s1, await claimOf(b), () => new Date())).toBe(
        "signed",
      );
      await queueJob(k, b, "receipt_resign");
      const rj = await claimOf(b, "receipt_resign");
      expect(await runReceiptSign(pgx.worker, s2, rj, () => new Date())).toBe("signed");
      expect((await stored(k, b)).map((r) => r.receiptVersion)).toEqual([1, 1]);
      // A re-sign job after the content moved: never a new version; drift, logged, job done.
      await verify(k, b);
      await queueJob(k, b, "receipt_resign");
      // One claim takes both jobs of the action: the re-sign and the moved content's own sign job.
      const both = await claimJobs(pgx.worker, new Date(Date.now() + 2000), 600, 100, [
        "receipt_sign",
        "receipt_resign",
      ]);
      const dj = both.find((x) => x.actionId === b && x.kind === "receipt_resign");
      const sj = both.find((x) => x.actionId === b && x.kind === "receipt_sign");
      if (dj === undefined || sj === undefined) throw new Error("both jobs of the action expected");
      expect(await runReceiptSign(pgx.worker, s2, dj, () => new Date())).toBe("ended_drift");
      expect(lines.at(-1)).toBe(`receipt_drift action=${b} kid=${k2.kid}`);
      expect((await jobRow(dj.jobId))?.status).toBe("done");
      expect((await stored(k, b)).map((r) => r.receiptVersion)).toEqual([1, 1]);
      // The moved content's own sign job signs version 2.
      expect(await runReceiptSign(pgx.worker, s1, sj, () => new Date())).toBe("signed");
      expect((await stored(k, b)).map((r) => r.receiptVersion)).toEqual([2, 1, 1]);
    }
  });

  it("content that changed between the read and the record ends the job; the newest content's own job signs it, in each tenant", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const j = await claimOf(a);
      const moved = beforeTx(2, () => verify(k, a));
      expect(await runReceiptSign(moved, s, j, () => new Date())).toBe("ended_content_changed");
      expect((await jobRow(j.jobId))?.status).toBe("done");
      expect(await stored(k, a)).toEqual([]);
      expect(await runReceiptSign(pgx.worker, s, await claimOf(a), () => new Date())).toBe(
        "signed",
      );
      const [r] = await stored(k, a);
      const v = await verifyReceipt(
        jwsOf(r ?? { payload: new Uint8Array(), signature: new Uint8Array() }),
        jwks,
        { expectedIssuer: ISS },
      );
      expect(v.payload?.verification).toMatchObject({ checks: [{ check: "rest_readback" }] });
    }
  });

  it("a payload the SDK refuses holds only its job: logged, deferred, signing stays on; another tenant still signs", async () => {
    // A builder ahead of the SDK: the payload carries a key the SDK does not know. The JWS is
    // re-signed with the configured key, so the real verifier sees a valid signature and refuses
    // the content (malformed).
    const ahead = async (...a: Parameters<typeof verifyReceipt>) => {
      const [h, p] = a[0].split(".") as [string, string];
      const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as object;
      const bytes = canonicalBytes({ ...payload, a_later_field: 1 });
      const input = `${h}.${Buffer.from(bytes).toString("base64url")}`;
      const priv = readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: key.b64,
          LEVYRAIL_RECEIPT_SIGNING_KID: key.kid,
          LEVYRAIL_RECEIPT_ISSUER: ISS,
        },
        "production",
      );
      if (priv.state !== "configured") throw new Error("no key");
      const sig = edSign(null, Buffer.from(input), priv.key.privateKey).toString("base64url");
      return verifyReceipt(`${input}.${sig}`, a[1], a[2]);
    };
    let held = true;
    const s = await signer({
      verify: async (...a) => {
        const v = held ? await ahead(...a) : await verifyReceipt(...a);
        held = false;
        return v;
      },
    });
    const a = await succeeded("A");
    const ja = await claimOf(a);
    const b = await succeeded("B");
    const jb = await claimOf(b);
    const before = Date.now();
    expect(await runReceiptSign(pgx.worker, s, ja, () => new Date())).toBe(
      "held_payload_malformed",
    );
    expect(lines.at(-1)).toBe(`receipt_held_for_review action=${a} reason=payload_malformed`);
    expect(s.gate.on).toBe(true);
    expect(await stored("A", a)).toEqual([]);
    const row = await jobRow(ja.jobId);
    expect(row?.status).toBe("queued");
    expect(Date.parse(row?.run_after ?? "")).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(await runReceiptSign(pgx.worker, s, jb, () => new Date())).toBe("signed");
    expect((await stored("B", b)).map((r) => r.receiptVersion)).toEqual([1]);
  });

  it("rule 5, by the record function's calls: an answer is rethrown with no read; a second failure is never followed by a third call", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      // The database answered (a SQLSTATE that is not 55P03): rethrown, not read back.
      const a = await succeeded(k);
      spy.fail.push(new ReceiptSignerDbError("record_receipt_signature", "40001", noSqlstate()));
      const ja = await claimOf(a);
      const c1 = await counted(() => runReceiptSign(pgx.worker, s, ja, () => new Date()));
      expect(c1.result).toBeInstanceOf(ReceiptSignerDbError);
      expect({ record: c1.record, list: c1.list }).toEqual({ record: 1, list: 1 });
      expect(await stored(k, a)).toEqual([]);
      // No answer twice, the claim still ours: read back once, called once more, then rethrown.
      const b = await succeeded(k);
      spy.fail.push(noSqlstate(), noSqlstate());
      const jb = await claimOf(b);
      const c2 = await counted(() => runReceiptSign(pgx.worker, s, jb, () => new Date()));
      expect(c2.result).toBeInstanceOf(Error);
      expect({ record: c2.record, list: c2.list }).toEqual({ record: 2, list: 2 });
      // No answer, then "claim gone" while it is still ours: read back after each, never a third.
      const d = await succeeded(k);
      spy.fail.push(
        noSqlstate(),
        new ReceiptSignerDbError("record_receipt_signature", "55P03", noSqlstate()),
      );
      const jd = await claimOf(d);
      const c3 = await counted(() => runReceiptSign(pgx.worker, s, jd, () => new Date()));
      expect(c3.result).toBeInstanceOf(ReceiptSignerDbError);
      expect({ record: c3.record, list: c3.list }).toEqual({ record: 2, list: 3 });
      expect(await stored(k, d)).toEqual([]);
      expect(spy.fail).toEqual([]);
    }
  });

  it("already signed (LRR01) ends the job; a key with no published row turns signing off as key_not_found", async () => {
    const s = await signer();
    const a = await succeeded("B");
    spy.fail.push(new ReceiptSignRefused("receipt_already_signed"));
    const ja = await claimOf(a);
    expect(await runReceiptSign(pgx.worker, s, ja, () => new Date())).toBe("ended_already_signed");
    expect((await jobRow(ja.jobId))?.status).toBe("done");
    // The gate's key names a kid with no row (its row was checked, then is gone from the list).
    const real = s.gate;
    const gate = new Proxy(real, {
      get(t, p) {
        if (p === "key") return { ...(t.key ?? {}), kid: "lr-202612-00000000" };
        const v = Reflect.get(t, p, t) as unknown;
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    const b = await succeeded("A");
    const jb = await claimOf(b);
    const c = await counted(() => runReceiptSign(pgx.worker, { ...s, gate }, jb, () => new Date()));
    expect(c).toEqual({ result: "deferred", record: 0, list: 1 });
    expect(real.on).toBe(false);
    expect(lines.at(-1)).toBe(`receipt_signing_unavailable kid=${key.kid} reason=key_not_found`);
    expect((await jobRow(jb.jobId))?.status).toBe("queued");
  });

  it("a payload over 16 KiB is never signed: logged held for review, the job ends", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      await verify(k, a, 220);
      const j = await claimOf(a);
      expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("ended_too_large");
      expect(lines.at(-1)).toBe(`receipt_held_for_review action=${a} reason=payload_too_large`);
      expect((await jobRow(j.jobId))?.status).toBe("done");
      expect(await stored(k, a)).toEqual([]);
    }
  });

  it("the 16 KiB limit holds to the byte: 16384 bytes are signed, 16385 are held for review", async () => {
    // Every field but the checks has a fixed size: a check is 81 bytes and a comma, and an
    // unknown result 3 bytes more than a pass, so (190, 134) is 16384 bytes and (191, 107) one more.
    const s = await signer();
    const a = await succeeded("A");
    await verify("A", a, 190, 134);
    expect(await runReceiptSign(pgx.worker, s, await claimOf(a), () => new Date())).toBe("signed");
    const [at] = await stored("A", a);
    expect(at?.payload.length).toBe(16_384);
    const b = await succeeded("B");
    await verify("B", b, 191, 107);
    const jb = await claimOf(b);
    expect(await runReceiptSign(pgx.worker, s, jb, () => new Date())).toBe("ended_too_large");
    expect(lines.at(-1)).toBe(`receipt_held_for_review action=${b} reason=payload_too_large`);
    expect(await stored("B", b)).toEqual([]);
  });

  it("signing off when a claimed job runs: deferred an hour, nothing stored, in both tenants", async () => {
    const s = await signer();
    const js = [];
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      js.push({ k, a, j: await claimOf(a) });
    }
    s.gate.turnOff(new Date(), "key_unusable");
    const before = Date.now();
    for (const { k, a, j } of js) {
      expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("deferred");
      expect(await stored(k, a)).toEqual([]);
      const row = await jobRow(j.jobId);
      expect(row?.status).toBe("queued");
      expect(Date.parse(row?.run_after ?? "")).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    }
  });

  it("a signature checked only against the derived key is not enough: the published key decides", async () => {
    // The gate's own comparison regressed: its key claims another public key, and the signer
    // signs with that other key. Verified with the derived key it would pass.
    const other = generateKeyPairSync("ed25519");
    const s = await signer({
      sign: (_k, input) => new Uint8Array(edSign(null, input, other.privateKey)),
    });
    const real = s.gate;
    const otherRaw = new Uint8Array(
      Buffer.from(other.publicKey.export({ format: "jwk" }).x ?? "", "base64url"),
    );
    const gate = new Proxy(real, {
      get(t, p) {
        if (p === "key") return { ...(t.key ?? {}), publicKey: otherRaw };
        const v = Reflect.get(t, p, t) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const a = await succeeded("B");
    expect(
      await runReceiptSign(pgx.worker, { ...s, gate }, await claimOf(a), () => new Date()),
    ).toBe("self_verify_failed");
    expect(await stored("B", a)).toEqual([]);
  });

  it("an unknown outcome whose claim is gone meanwhile: left as it is, never called again", async () => {
    const s = await signer();
    for (const k of ["A", "B"] as const) {
      const a = await succeeded(k);
      const j = await claimOf(a);
      let txs = 0;
      const lostClaim = new Proxy(pgx.worker, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (fn: (tx: Db) => Promise<unknown>) => {
              if (++txs === 2) {
                // Its lease ended and the job went back to the queue; then the answer is lost.
                await withOrg(pgx.worker, ten[k].org, (tx) =>
                  deferSigningJob(
                    tx,
                    { jobId: j.jobId, claimToken: j.claimToken },
                    new Date(Date.now() + 60_000),
                  ),
                );
                throw new Error("Connection terminated unexpectedly");
              }
              return target.transaction(fn);
            };
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
      // The lost call never reached the function (its transaction failed first), and after the
      // read showed the claim gone the job does not call it: no record call at all.
      const c = await counted(() => runReceiptSign(lostClaim, s, j, () => new Date()));
      expect(c).toEqual({ result: "unknown_left", record: 0, list: 2 });
      expect(await stored(k, a)).toEqual([]);
      expect((await jobRow(j.jobId))?.status).toBe("queued");
    }
  });

  it("an erased org's jobs are ended by the worker, on the read and on the record; another org still signs", async () => {
    for (const k of ["C", "D"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 6 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(800 + i),
        })),
      );
      ten[k] = t;
    }
    const s = await signer();
    const erase = () =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
              values (${ten.C.org}::uuid, now(), gen_random_uuid())`,
        );
      });
    // Claimed one by one: claimOf claims every queued signing job.
    const c1 = await succeeded("C");
    const j1 = await claimOf(c1);
    const c2 = await succeeded("C");
    const j2 = await claimOf(c2);
    // Erased after the read, before the record.
    expect(await runReceiptSign(beforeTx(2, erase), s, j1, () => new Date())).toBe(
      "ended_org_erased",
    );
    // Erased before the read.
    expect(await runReceiptSign(pgx.worker, s, j2, () => new Date())).toBe("ended_org_erased");
    for (const j of [j1, j2]) expect((await jobRow(j.jobId))?.status).toBe("done");
    expect([...(await stored("C", c1)), ...(await stored("C", c2))]).toEqual([]);
    const d = await succeeded("D");
    expect(await runReceiptSign(pgx.worker, s, await claimOf(d), () => new Date())).toBe("signed");
  });

  // Last: it revokes the file's key.
  it("a key revoked while the worker runs: the record is refused, signing turns off, the job waits an hour", async () => {
    const s = await signer();
    const a = await succeeded("A");
    const j = await claimOf(a);
    const b = await succeeded("B");
    const jb = await claimOf(b);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [key.kid]);
    const before = Date.now();
    expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("deferred");
    expect(await stored("A", a)).toEqual([]);
    expect(s.gate.on).toBe(false);
    const row = await jobRow(j.jobId);
    expect(row?.status).toBe("queued");
    expect(Date.parse(row?.run_after ?? "")).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(lines.at(-1)).toBe(`receipt_signing_unavailable kid=${key.kid} reason=key_unusable`);
    // B's job, claimed before, waits the same way: nothing of B's is signed or ended.
    expect(await runReceiptSign(pgx.worker, s, jb, () => new Date())).toBe("deferred");
    expect(await stored("B", b)).toEqual([]);
    expect((await jobRow(jb.jobId))?.status).toBe("queued");
  });
});
