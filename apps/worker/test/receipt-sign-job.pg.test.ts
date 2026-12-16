// REAL POSTGRES: the worker's signing job (ADR-018a §2.5; §4 tests 3 and 5). Tenants A and B,
// each with its own site. The job reads receipt_sign_input, signs the JWS signing input with the
// configured key, verifies its own JWS with the published key, and records it; refusals and an
// unknown outcome are handled as §2.4 and rule 5 say.
import { createHash, sign as edSign, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  type ClaimedJob,
  type Db,
  claimJobs,
  cmsDrafts,
  jobs,
  listReceiptSignatures,
  recordReceiptSignature,
  withOrg,
} from "@levyrail/db";
import { verifyReceipt } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";
import { kindsFor } from "../src/run.js";

type K = "A" | "B";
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
  const claimOf = async (actionId: string): Promise<ClaimedJob> => {
    // run_after is the database clock at enqueue: claim a little ahead of this process's clock.
    const got = await claimJobs(pgx.worker, new Date(Date.now() + 2000), 600, 100, [
      "receipt_sign",
      "receipt_resign",
    ]);
    const mine = got.find((j) => j.actionId === actionId);
    if (mine === undefined) throw new Error("no signing job was claimed for the action");
    return mine;
  };
  const verify = async (k: K, actionId: string) => {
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
        [
          {
            check: "rest_readback",
            result: "pass",
            evidence: { status: "publish" },
            checkedAt: new Date(T0.getTime() + 1000),
          },
        ],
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

  it("a key revoked while the worker runs: the record is refused, signing turns off, the job waits an hour", async () => {
    const s = await signer();
    const a = await succeeded("A");
    const j = await claimOf(a);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [key.kid]);
    const before = Date.now();
    expect(await runReceiptSign(pgx.worker, s, j, () => new Date())).toBe("deferred");
    expect(await stored("A", a)).toEqual([]);
    expect(s.gate.on).toBe(false);
    const row = await jobRow(j.jobId);
    expect(row?.status).toBe("queued");
    expect(Date.parse(row?.run_after ?? "")).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(lines.at(-1)).toBe(`receipt_signing_unavailable kid=${key.kid} reason=key_unusable`);
  });
});
