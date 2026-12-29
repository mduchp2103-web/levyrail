// REAL POSTGRES: migration 0066 (LEV-010 slice L2b; ADR-010 §2.8 point 2;
// docs/lev-010/spec-erasure.md §3 "Mutable tenant content"): after an org's content is erased,
// a stored idempotent response, an outbox event, a delivery error and a webhook endpoint of that
// org hold nothing of the customer's. Tenants A and B. The erasure here is the owner taking
// `erasure_lock()` and inserting the marker (`erase_account()` is a later slice).
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  beginIdempotent,
  completeIdempotent,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const NOW = new Date("2027-03-04T10:00:00Z");
const TOMB = { erased: true };

describePg("erasure write guard, mutable content (0066, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: string;
  let B: string;
  const endpoint = {} as Record<"A" | "B", string>;
  const user = {} as Record<"A" | "B", string>;

  const begin = (org: string, key: string) =>
    withOrg(app, org, (tx) => beginIdempotent(tx, org, key, "POST", "/v1/x", hex(key), NOW));
  const complete = (org: string, key: string, body: unknown) =>
    withOrg(app, org, (tx) => completeIdempotent(tx, org, key, 201, body));
  const bodies = (org: string) =>
    queryRows<{ key: string; response_body: unknown }>(
      pgx.admin,
      sql`select key, response_body from idempotency_keys where org_id = ${org}::uuid order by key`,
    );
  const events = (org: string) =>
    queryRows<{ event: Record<string, unknown> }>(
      pgx.admin,
      sql`select event from outbox_events where org_id = ${org}::uuid order by created_at, id`,
    );
  /** A failed attempt recorded after the pending row of the latest event, as `deliver()` writes it. */
  const fail = (org: string, error: string) =>
    withOrg(app, org, (tx) =>
      tx.execute(
        sql`insert into outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, status_code, error, recorded_at)
            select gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt, 'failed', 500, ${error}, now()
            from outbox_deliveries d where d.org_id = ${org}::uuid
            order by d.recorded_at desc, d.seq desc limit 1`,
      ),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    // The free-text errors below are rows of before 0124 (ADR-028 §2.5): its closed-code CHECK is
    // NOT VALID, so such rows stay in the table. This file writes them as they were then.
    // 0124's own text, so the re-added CHECK cannot drift from the migration.
    const [errorCheck] = await queryRows<{ def: string }>(
      pgx.admin,
      sql`select pg_get_constraintdef(oid) as def from pg_constraint
          where conname = 'outbox_deliveries_error_known'`,
    );
    const errorCheckDef = (errorCheck?.def ?? "").replace(/ NOT VALID$/, "");
    if (!errorCheckDef.startsWith("CHECK")) throw new Error("0124's CHECK is missing");
    await pgx.admin.execute(
      sql`alter table outbox_deliveries drop constraint outbox_deliveries_error_known`,
    );
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
    for (const [k, org] of [
      ["A", A],
      ["B", B],
    ] as const) {
      user[k] = await createUser(pgx.admin, org);
      const e = await withOrg(app, org, (tx) =>
        registerWebhookEndpoint(
          tx,
          kek,
          org,
          `https://${k.toLowerCase()}.example/h`,
          ["com.levyrail.test"],
          user[k],
        ),
      );
      endpoint[k] = e.id;
      await begin(org, "before");
      await complete(org, "before", { said: `words of ${k}` });
      await begin(org, "open");
      await withOrg(app, org, (tx) =>
        enqueueEvent(tx, org, { id: uuidv7(), type: "com.levyrail.test", data: { k } }, NOW),
      );
      await fail(org, `connect ECONNREFUSED ${k.toLowerCase()}.example`);
    }
    // From here on the table is as 0124 leaves it: the CHECK back, NOT VALID over the rows above.
    await pgx.admin.execute(
      sql.raw(
        `alter table outbox_deliveries add constraint outbox_deliveries_error_known ${errorCheckDef} not valid`,
      ),
    );
    // The erasure of A.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [A]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [A, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the guard is on the four tables, last among their triggers of the same event", async () => {
    const rows = await queryRows<{
      t: string;
      f: string;
      args: string;
      upd: boolean;
      last: boolean;
    }>(
      pgx.admin,
      sql`select g.tgrelid::regclass::text as t, g.tgfoid::regproc::text as f,
                 replace(rtrim(encode(g.tgargs, 'escape'), '\\000'), '\\000', ',') as args,
                 g.tgtype & 16 > 0 as upd,
                 not exists (select 1 from pg_trigger o where o.tgrelid = g.tgrelid
                   and not o.tgisinternal and o.tgtype & 2 > 0 and o.tgtype & 4 > 0
                   and o.tgname > g.tgname) as last
          from pg_trigger g
          where g.tgname = 'zz_erasure_guard'
            and g.tgrelid::regclass::text in
              ('idempotency_keys', 'outbox_events', 'outbox_deliveries', 'webhook_endpoints')
          order by 1`,
    );
    expect(rows.every((r) => r.last)).toBe(true);
    expect(rows.map((r) => `${r.t} ${r.f}(${r.args}) update=${String(r.upd)}`)).toEqual([
      "idempotency_keys erasure_guard(tombstone,response_body) update=true",
      "outbox_deliveries erasure_guard(tombstone,error) update=false",
      "outbox_events erasure_guard_outbox_event() update=false",
      "webhook_endpoints erasure_guard(refuse) update=false",
    ]);
    const grants = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from pg_proc p
          where p.proname = 'erasure_guard_outbox_event'
            and (has_function_privilege('levyrail_app', p.oid, 'execute')
              or has_function_privilege('public', p.oid, 'execute'))`,
    );
    expect(grants[0]?.n).toBe("0");
  });

  it("a response stored after the erasure is the tombstone, on insert and on completion; tenant B's is whole", async () => {
    // "open" was begun before the erasure and is completed after it.
    await complete(A, "open", { said: "late words of A" });
    await complete(B, "open", { said: "late words of B" });
    await begin(A, "after");
    await complete(A, "after", { said: "more words of A" });
    expect(await bodies(A)).toEqual([
      { key: "after", response_body: TOMB },
      // Written before the erasure: this slice does not touch it (erase_account does).
      { key: "before", response_body: { said: "words of A" } },
      { key: "open", response_body: TOMB },
    ]);
    expect(await bodies(B)).toEqual([
      { key: "before", response_body: { said: "words of B" } },
      { key: "open", response_body: { said: "late words of B" } },
    ]);
    // A row that arrives with its response already in it (no product path does this today).
    for (const org of [A, B]) {
      await pgx.admin.execute(
        sql`insert into idempotency_keys (org_id, key, method, path, fingerprint, state, response_status, response_body, expires_at)
            select k.org_id, 'whole', k.method, k.path, k.fingerprint, 'completed', 200, '{"said":"in one write"}'::jsonb, k.expires_at
            from idempotency_keys k where k.org_id = ${org}::uuid and k.key = 'before'`,
      );
    }
    const whole = await queryRows<{ org_id: string; response_body: unknown }>(
      pgx.admin,
      sql`select org_id, response_body from idempotency_keys where key = 'whole'
          order by (org_id = ${A}::uuid) desc`,
    );
    expect(whole).toEqual([
      { org_id: A, response_body: TOMB },
      { org_id: B, response_body: { said: "in one write" } },
    ]);
    // A replay still answers.
    const again = await begin(A, "after");
    expect(again).toMatchObject({ outcome: "replay", responseStatus: 201, responseBody: TOMB });
  });

  it("an event queued after the erasure keeps its id and type and nothing else", async () => {
    const id = uuidv7();
    for (const org of [A, B]) {
      await withOrg(app, org, (tx) =>
        enqueueEvent(
          tx,
          org,
          { id: org === A ? id : uuidv7(), type: "com.levyrail.test", data: { late: true } },
          NOW,
        ),
      );
    }
    const a = await events(A);
    expect(a).toHaveLength(2);
    expect(a[0]?.event).toMatchObject({ data: { k: "A" } });
    expect(a[1]?.event).toEqual({ erased: true, id, type: "com.levyrail.test" });
    const b = await events(B);
    expect(b[1]?.event).toMatchObject({ type: "com.levyrail.test", data: { late: true } });
  });

  it("a delivery error recorded after the erasure is the tombstone; a row without an error stays without", async () => {
    await fail(A, "connect ECONNREFUSED a.example (late)");
    await fail(B, "connect");
    const errors = (org: string) =>
      queryRows<{ error: string | null }>(
        pgx.admin,
        sql`select error from outbox_deliveries where org_id = ${org}::uuid and seq > 0
            order by recorded_at, seq`,
      ).then((r) => r.map((x) => x.error));
    expect(await errors(A)).toEqual(["connect ECONNREFUSED a.example", "erased"]);
    expect(await errors(B)).toEqual(["connect ECONNREFUSED b.example", "connect"]);
    const pendingRows = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from outbox_deliveries
          where org_id = ${A}::uuid and seq = 0 and error is null`,
    );
    // One pending row per event of A, the one queued after the erasure included.
    expect(pendingRows[0]?.n).toBe("2");
  });

  it("a new webhook endpoint is refused after the erasure; tenant B registers one", async () => {
    await expectDbError(
      withOrg(app, A, (tx) =>
        registerWebhookEndpoint(tx, kek, A, "https://a2.example/h", ["com.levyrail.test"], user.A),
      ),
      /content_erased/,
    );
    const e = await withOrg(app, B, (tx) =>
      registerWebhookEndpoint(tx, kek, B, "https://b2.example/h", ["com.levyrail.test"], user.B),
    );
    expect(e.id).not.toBe(endpoint.B);
  });
});
