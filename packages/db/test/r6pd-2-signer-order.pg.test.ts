// REAL POSTGRES: the erasure updates the actions of an org while it holds the org's gate, so the
// writer of a receipt's signature passes that gate before it locks its action (ADR-017a: the gate is
// the first lock). Two tenants: A is erased while its signer is at work, B only signs.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { action, authorize, move, queue, workflow } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://api.signer.example";
type Json = null | string | number | Json[] | { [k: string]: Json };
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
const sha = (b: Buffer) => createHash("sha256").update(b).digest();
const outcome = (r: PromiseSettledResult<unknown>): string => {
  if (r.status === "fulfilled") return "done";
  let code = "no code";
  for (let e: unknown = r.reason; e instanceof Error; e = e.cause)
    code = (e as { code?: string }).code ?? code;
  return code;
};

describePg("a receipt is signed while its account is erased (real Postgres)", () => {
  let pgx: FreshPostgres;
  let [A, B] = [] as unknown as [DelegatedTenant, DelegatedTenant];
  const pair = generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${sha(raw).toString("hex").slice(0, 8)}`;

  beforeAll(async () => {
    pgx = await freshPostgres();
    A = await delegatedTenant(pgx, "SignerA", 1_000_000n);
    B = await delegatedTenant(pgx, "SignerB", 1_000_000n);
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A closed action of `t`, its signing job claimed, and the call that stores the signature. */
  const claimed = async (t: DelegatedTenant) => {
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, "w"));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, "s"));
    await withOrg(pgx.app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) => queue(tx, t, a));
    await withOrg(pgx.app, t.org, (tx) =>
      move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"),
    );
    await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
    const [c] = await withOrg(pgx.worker, t.org, (tx) =>
      queryRows<{ job: string; claim: string }>(
        tx,
        sql`select job_id as job, claim_token as claim
              from claim_jobs(50, clock_timestamp(), 600, array['receipt_sign'])`,
      ),
    );
    const [p] = await withOrg(pgx.worker, t.org, (tx) =>
      queryRows<{ p: Record<string, Json> }>(
        tx,
        sql`select receipt_sign_input(${c?.job}::uuid, ${c?.claim}::uuid) as p`,
      ),
    );
    const payload = Buffer.from(jcs({ ...p?.p, iss: ISS, receipt_version: 1 }), "utf8");
    const store = () =>
      withOrg(pgx.worker, t.org, (tx) =>
        queryRows(
          tx,
          sql`select record_receipt_signature(${c?.job}::uuid, ${c?.claim}::uuid, ${payload}, ${sha(payload)},
                ${kid}, ${sign(null, payload, pair.privateKey)}, clock_timestamp())`,
        ),
      );
    return { id: a.id, store };
  };
  const signatures = (id: string) =>
    queryRows(pgx.admin, sql`select 1 from receipt_signatures where action_id = ${id}::uuid`);
  /** Until `n` sessions of this database wait for a lock. */
  const waiting = (n: number) =>
    expect
      .poll(
        async () =>
          (
            await queryRows<{ n: number }>(
              pgx.admin,
              sql`select count(*)::int as n from pg_stat_activity
                   where datname = current_database() and wait_event_type = 'Lock'`,
            )
          )[0]?.n,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(n);

  it("both end: the signature is stored, then the account is erased; neither is a deadlock", async () => {
    const a = await claimed(A);
    const b = await claimed(B);
    // Other work is not the subject here; the erasure refuses while there is any.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update jobs set status = 'done' where org_id = ${A.org}::uuid and kind <> 'receipt_sign' and status in ('queued', 'claimed')`,
      );
    });
    const [person] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with own as (select person_id as id from users where org_id = ${A.org}::uuid and person_id is not null),
               p as (insert into people (id, email)
                     select gen_random_uuid(), 'owner@signer-a.example' where not exists (select 1 from own)
                     returning id),
               u as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), ${A.org}::uuid, 'owner', p.id from p)
          select id from own union all select id from p`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      A.org,
    ]);
    const x = await pgx.adminPool.connect();
    let done: PromiseSettledResult<unknown>[];
    try {
      // the signer has locked its action and waits for the key
      await x.query("begin");
      await x.query("select 1 from receipt_signing_keys where kid = $1 for update", [kid]);
      const signing = a.store();
      await waiting(1);
      const erasing = pgx.adminPool.query(
        "select class from erase_account($1::uuid, 'operator one', 'request', false)",
        [person?.id],
      );
      const all = Promise.allSettled([signing, erasing]);
      await waiting(2);
      await x.query("rollback");
      done = await all;
    } finally {
      await x.query("rollback");
      x.release();
    }
    expect(done.map(outcome)).toEqual(["done", "done"]);
    // stored first, then removed with the rest of the erased account
    expect(await signatures(a.id)).toEqual([]);
    // B's signer is not held by A's erasure and signs as before.
    await b.store();
    expect(await signatures(b.id)).toHaveLength(1);
  });
});
