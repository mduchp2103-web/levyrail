// REAL POSTGRES: migration 0118, queue_receipt_resign (ADR-018a §2.7; §4 test 7, database part).
// After a key is revoked, the ops script (as the table owner) queues one receipt_resign job for
// every action whose LATEST version is signed only by revoked keys, in an org that is not erased;
// never for an action that was never signed. The re-sign job then signs the same bytes with a key
// that is not revoked (0117). Tenants A and B, C for the erasure, D for the erasure marker alone;
// two sites (A's and B's).
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type CheckOutcome, cmsDrafts, jobs, recordVerification, withOrg } from "../src/index.js";
import { T0, action, authorize, move, queue, workflow } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C" | "D";
type Claim = { job_id: string; claim_token: string; action_id: string };
type Key = { kid: string; raw: Buffer; priv: KeyObject; iss: string };
type Json = null | string | number | Json[] | { [k: string]: Json };

const ISS = "https://api.resign.example";
const ISS_RETIRED = "https://api.resign-retired.example";

/** RFC 8785 for the payload's shapes: sorted keys, no spaces; strings and integers only. */
const jcs = (v: Json): string =>
  Array.isArray(v)
    ? `[${v.map(jcs).join(",")}]`
    : v !== null && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${jcs(v[k] ?? null)}`)
          .join(",")}}`
      : JSON.stringify(v);

const newKey = (iss: string): Key => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { kid: `lr-202612-${h}`, raw, priv: privateKey, iss };
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest();

describePg("queue_receipt_resign (0118, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, DelegatedTenant>;
  const old = newKey(ISS);
  const fresh = newKey(ISS);
  const retired = newKey(ISS_RETIRED);
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B", "C", "D"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 12 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(500 + i),
        })),
      );
      ten[k] = t;
    }
    // The first key of each issuer is active at once. `fresh` is added 25 hours ahead; setup only,
    // as the owner with the guard off, its activation is moved into the past.
    for (const key of [old, retired])
      await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
        key.kid,
        key.raw,
        key.iss,
      ]);
    await pgx.adminPool.query(
      "select add_receipt_signing_key($1, $2, $3, now() + interval '25 hours')",
      [fresh.kid, fresh.raw, fresh.iss],
    );
    await pgx.adminPool.query(`begin;
      alter table receipt_signing_keys disable trigger user;
      update receipt_signing_keys set activated_at = now() - interval '1 minute' where kid = '${fresh.kid}';
      alter table receipt_signing_keys enable trigger user;
      commit;`);
  });
  afterAll(async () => {
    await pgx.close();
  });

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
  const claimOf = async (k: K, actionId: string, kind = "receipt_sign"): Promise<Claim> => {
    const got = await withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id from claim_jobs(1000, clock_timestamp(), 600, array[${kind}])`,
      ),
    );
    const mine = got.find((c) => c.action_id === actionId);
    if (mine === undefined) throw new Error(`no ${kind} job was claimed for the action`);
    return mine;
  };
  const input = async (k: K, c: Claim) =>
    (
      await withOrg(pgx.worker, ten[k].org, (tx) =>
        queryRows<{ p: Record<string, Json> }>(
          tx,
          sql`select receipt_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid) as p`,
        ),
      )
    )[0]?.p ?? {};
  /** Signs the content at a version with a key and stores it through the writer. */
  const signAs = async (k: K, c: Claim, p: Record<string, Json>, version: number, key: Key) => {
    const payload = Buffer.from(jcs({ ...p, iss: key.iss, receipt_version: version }), "utf8");
    return withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<{ v: number }>(
        tx,
        sql`select record_receipt_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${payload},
              ${sha(payload)}, ${key.kid}, ${sign(null, payload, key.priv)}, clock_timestamp()) as v`,
      ),
    ).then((r) => r[0]?.v);
  };
  /** A re-sign job inserted by the owner (as queue_receipt_resign would), then claimed. */
  const resignJob = async (k: K, actionId: string) => {
    await pgx.admin
      .insert(jobs)
      .values({
        orgId: ten[k].org,
        kind: "receipt_resign",
        actionId,
        runAfter: new Date(Date.now() - 1000),
      })
      .onConflictDoNothing();
    return claimOf(k, actionId, "receipt_resign");
  };
  const verified = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const t = ten[k];
    const [j] = await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const [v] = (
      await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_jobs(1000, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
      )
    ).filter((r) => r.job_id === j?.id);
    await withOrg(pgx.worker, t.org, (tx) =>
      recordVerification(
        tx,
        { jobId: v?.job_id ?? "", claimToken: v?.claim_token ?? "", orgId: t.org, actionId },
        [
          {
            check: "rest_readback",
            result,
            evidence: { status: "publish" },
            checkedAt: new Date(T0.getTime() + 1000),
          },
        ],
        new Date(T0.getTime() + 2000),
      ),
    );
  };
  /** Version 1 signed by the given keys (the first by the sign job, the others by re-sign jobs). */
  const signedV1 = async (k: K, keys: Key[]) => {
    const a = await succeeded(k);
    const c = await claimOf(k, a);
    const p = await input(k, c);
    for (const [i, key] of keys.entries())
      expect(await signAs(k, i === 0 ? c : await resignJob(k, a), p, 1, key)).toBe(1);
    return a;
  };
  const queuedResign = async () =>
    (
      await queryRows<{ action_id: string }>(
        pgx.admin,
        sql`select action_id from jobs where kind = 'receipt_resign' and status = 'queued' order by action_id`,
      )
    ).map((r) => r.action_id);

  it("queues exactly the actions whose latest version is signed only by revoked keys, in orgs not erased, for each tenant", async () => {
    // Only the revoked key, in A and in B: queued.
    const onlyOldA = await signedV1("A", [old]);
    const onlyOldB = await signedV1("B", [old]);
    // Also by a key that is not revoked: not queued.
    const bothA = await signedV1("A", [old, fresh]);
    // By a key that is only retired: its signature stays valid, not queued.
    const retiredB = await signedV1("B", [retired]);
    // Latest version by the revoked key only, an older one by a good key: queued.
    const latestOldB = await signedV1("B", [fresh]);
    await verified("B", latestOldB, "pass");
    const c2 = await claimOf("B", latestOldB);
    expect(await signAs("B", c2, await input("B", c2), 2, old)).toBe(2);
    // The reverse: an older version by the revoked key only, the latest by a good key: not queued.
    const latestFreshA = await signedV1("A", [old]);
    await verified("A", latestFreshA, "pass");
    const c3 = await claimOf("A", latestFreshA);
    expect(await signAs("A", c3, await input("A", c3), 2, fresh)).toBe(2);
    // Never signed: not queued (no back-signing).
    const neverA = await succeeded("A");
    // An erased org's action signed by the revoked key: not queued.
    const erasedC = await signedV1("C", [old]);
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'owner@c.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${ten.C.org}::uuid, 'owner', p.id from p returning person_id as id`,
    );
    await withOrg(pgx.worker, ten.C.org, (tx) =>
      tx.execute(
        sql`select finish_job(d.job_id, 'done', d.claim_token)
            from claim_jobs(1000, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) d`,
      ),
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      ten.C.org,
    ]);
    await pgx.adminPool.query(
      "select class from erase_account($1::uuid, 'operator one', 'request', false)",
      [person?.id],
    );

    // The marker without the deletion: org D keeps its signatures but carries the erasure marker
    // (setup only, as the owner with the triggers off, reusing C's erasure request). Erasure
    // itself deletes the signatures (0114), so this is the only way to reach the marker check.
    const markedD = await signedV1("D", [old]);
    await pgx.adminPool.query(`begin;
      alter table org_content_erasures disable trigger user;
      insert into org_content_erasures (org_id, erased_at, erasure_request_id)
        select '${ten.D.org}', now(), erasure_request_id from org_content_erasures where org_id = '${ten.C.org}';
      alter table org_content_erasures enable trigger user;
      commit;`);

    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [retired.kid]);
    // Before the revocation nothing is stale.
    expect((await pgx.adminPool.query("select queue_receipt_resign() as n")).rows[0]).toEqual({
      n: 0,
    });
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [old.kid]);
    expect((await pgx.adminPool.query("select queue_receipt_resign() as n")).rows[0]).toEqual({
      n: 3,
    });
    const want = [onlyOldA, onlyOldB, latestOldB].sort();
    expect(await queuedResign()).toEqual(want);
    for (const a of [bothA, retiredB, latestFreshA, neverA, erasedC, markedD])
      expect(await queuedResign()).not.toContain(a);
    // The jobs belong to the action's own org.
    const orgs = await queryRows<{ action_id: string; org_id: string }>(
      pgx.admin,
      sql`select action_id, org_id from jobs where kind = 'receipt_resign' and status = 'queued'`,
    );
    for (const r of orgs) expect(r.org_id).toBe(r.action_id === onlyOldA ? ten.A.org : ten.B.org);
    // A second run queues nothing more: the queued jobs cover them.
    expect((await pgx.adminPool.query("select queue_receipt_resign() as n")).rows[0]).toEqual({
      n: 0,
    });
    expect(await queuedResign()).toEqual(want);

    // The re-sign jobs sign the same bytes with the good key, at the same version. One claim takes
    // them all (claim_jobs is cross-org); each is used in its own org.
    const claimed = await withOrg(pgx.worker, ten.A.org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(1000, clock_timestamp(), 600, array['receipt_resign'])`,
      ),
    );
    expect(claimed.map((c) => c.action_id).sort()).toEqual(want);
    for (const [k, a, v] of [
      ["A", onlyOldA, 1],
      ["B", onlyOldB, 1],
      ["B", latestOldB, 2],
    ] as const) {
      const r = claimed.find((c) => c.action_id === a) ?? ({} as Claim);
      expect(await signAs(k, r, await input(k, r), v, fresh)).toBe(v);
      const rows = await queryRows<{ kid: string; payload: Buffer }>(
        pgx.admin,
        sql`select kid, payload from receipt_signatures where action_id = ${a}::uuid and receipt_version = ${v}`,
      );
      expect(rows.map((x) => x.kid).sort()).toEqual([old.kid, fresh.kid].sort());
      const [x, y] = rows.map((x) =>
        Buffer.from(x.payload).toString("utf8").replace(fresh.iss, ""),
      );
      expect(x).toBe(y);
    }
    // Once re-signed, the action is no longer stale.
    expect((await pgx.adminPool.query("select queue_receipt_resign() as n")).rows[0]).toEqual({
      n: 0,
    });
  });

  it("no runtime role may execute it", async () => {
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role, has_function_privilege(r.oid, 'queue_receipt_resign(integer)', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.run)).toEqual([]);
    // PUBLIC has no EXECUTE either: no grant names it.
    const [pub] = await queryRows<{ public_run: boolean }>(
      pgx.admin,
      sql`select exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                          where p.oid = 'queue_receipt_resign(integer)'::regprocedure
                            and a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_run`,
    );
    expect(pub?.public_run).toBe(false);
    await expectDbError(
      withOrg(pgx.worker, ten.A.org, (tx) => tx.execute(sql`select queue_receipt_resign()`)),
      /permission denied/,
    );
  });

  /** A first key of its own issuer, active at once. */
  const issuerKey = async (iss: string) => {
    const key = newKey(iss);
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [
      key.kid,
      key.raw,
      key.iss,
    ]);
    return key;
  };
  const runQueue = async (limit?: number) =>
    Number(
      (
        await pgx.adminPool.query<{ n: number }>(
          limit === undefined
            ? "select queue_receipt_resign() as n"
            : "select queue_receipt_resign($1) as n",
          limit === undefined ? [] : [limit],
        )
      ).rows[0]?.n,
    );
  /** The receipt_resign jobs of one action, by status. */
  const resignJobs = async (actionId: string) =>
    (
      await queryRows<{ status: string }>(
        pgx.admin,
        sql`select status from jobs where kind = 'receipt_resign' and action_id = ${actionId}::uuid order by status`,
      )
    ).map((r) => r.status);

  it("only a READ COMMITTED caller may run it, and the batch limit is 1 to 10000 (C4 S1)", async () => {
    for (const level of ["repeatable read", "serializable"]) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query(`begin isolation level ${level}`);
        await expect(c.query("select queue_receipt_resign()")).rejects.toThrow(/read committed/i);
        await c.query("rollback");
      } finally {
        c.release();
      }
    }
    for (const bad of [0, -1, 10001])
      await expect(runQueue(bad)).rejects.toThrow(/limit must be 1 to 10000/);
    await expect(pgx.adminPool.query("select queue_receipt_resign(null)")).rejects.toThrow(
      /limit must be 1 to 10000/,
    );
  });

  it("works in batches of at most the limit, in action id order, until it returns 0 (C4 S3)", async () => {
    const key = await issuerKey("https://api.resign-batch.example");
    const ids: string[] = [];
    for (const k of ["A", "B", "A", "B", "A"] as const) ids.push(await signedV1(k, [key]));
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [key.kid]);
    const before = new Set(await queuedResign());
    expect([await runQueue(2), await runQueue(2), await runQueue(2), await runQueue(2)]).toEqual([
      2, 2, 1, 0,
    ]);
    const added = (await queuedResign()).filter((a) => !before.has(a));
    expect(added).toEqual([...ids].sort());
    // Each job belongs to its action's own org.
    const orgs = await queryRows<{ action_id: string; org_id: string }>(
      pgx.admin,
      sql`select j.action_id, j.org_id = a.org_id as same from jobs j join actions a on a.id = j.action_id
           where j.kind = 'receipt_resign' and j.action_id in (${sql.join(
             ids.map((i) => sql`${i}::uuid`),
             sql`, `,
           )})`,
    );
    expect(orgs).toHaveLength(5);
    for (const r of orgs) expect((r as unknown as { same: boolean }).same).toBe(true);
  });

  it("does not deadlock with defer_job on a claimed re-sign job, in either order (C4 S2)", async () => {
    const key = await issuerKey("https://api.resign-race.example");
    const x = { A: await signedV1("A", [key]), B: await signedV1("B", [key]) };
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [key.kid]);
    // A claimed re-sign job for each (inserted by the owner, as an earlier run would).
    const claim = { A: await resignJob("A", x.A), B: await resignJob("B", x.B) };
    const defer = (k: "A" | "B", c: Claim) =>
      withOrg(pgx.worker, ten[k].org, (tx) =>
        queryRows<{ r: string }>(
          tx,
          sql`select defer_job(${c.job_id}::uuid, ${c.claim_token}::uuid, clock_timestamp() + interval '1 hour') as r`,
        ),
      ).then((r) => r[0]?.r);

    // 1. A deferral in flight (A): the run waits for it, then finds the job queued again and
    //    queues only B's action.
    let ran = false;
    let run: Promise<number> | undefined;
    await withOrg(pgx.worker, ten.A.org, async (tx) => {
      const [r] = await queryRows<{ r: string }>(
        tx,
        sql`select defer_job(${claim.A.job_id}::uuid, ${claim.A.claim_token}::uuid, clock_timestamp() + interval '1 hour') as r`,
      );
      expect(r?.r).toBe("deferred");
      run = runQueue().then((n) => {
        ran = true;
        return n;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(ran).toBe(false);
    });
    // claim_jobs is cross-org, so jobs of earlier tests may be counted too; these two decide.
    expect(await run).toBeGreaterThanOrEqual(1);
    expect(await resignJobs(x.A)).toEqual(["queued"]);
    expect(await resignJobs(x.B)).toEqual(["claimed", "queued"]);

    // 2. A run in flight (B's job is already queued; make A's claimed again first): the deferral
    //    waits for it, then ends the claimed job as done, since the run's queued job covers it.
    const again = await withOrg(pgx.worker, ten.A.org, (tx) =>
      queryRows<Claim>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(1000, clock_timestamp() + interval '2 hours', 600, array['receipt_resign'])`,
      ),
    );
    const cA = again.find((c) => c.action_id === x.A);
    if (cA === undefined) throw new Error("A's deferred job was not claimed again");
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select queue_receipt_resign() as n");
      let deferred = false;
      const d = defer("A", cA).then((r) => {
        deferred = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(deferred).toBe(false);
      await c.query("commit");
      expect(await d).toBe("done");
    } finally {
      c.release();
    }
    expect(await resignJobs(x.A)).toEqual(["done", "queued"]);
  });
});
