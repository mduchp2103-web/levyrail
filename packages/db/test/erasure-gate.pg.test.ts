// REAL POSTGRES: migration 0064 (LEV-010 slice L1; ADR-010 §2.1 and §2.8 point 1;
// docs/lev-010/spec-erasure.md §5): the marker of an erased org, the operator's record of an
// erasure, and the erasure gate and hold that serialise writers of content with an erasure.
// Tenants A and B throughout; no runtime role reaches the lock rows, the record or the functions.
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** True when `p` is still waiting (for a lock) after `ms`. */
const pending = async (p: Promise<unknown>, ms = 400): Promise<boolean> =>
  Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    sleep(ms).then(() => true),
  ]);
/** `p` must settle, and soon. */
const soon = async <T>(p: Promise<T>, ms = 5000): Promise<T> =>
  Promise.race([
    p,
    sleep(ms).then(() => {
      throw new Error(`still waiting after ${String(ms)} ms`);
    }),
  ]);
const ERASED_AT = "2026-12-07T10:00:00.000Z";
const LATER = "2026-12-09T09:00:00.000Z";
const SHA = "ab".repeat(32);
/** The class id of the "passed" mark (0064): an advisory lock a session can also take itself. */
const MARK_CLASS = 1163018579;

describePg("erasure marker, record and gate (0064, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let A: string;
  let B: string;
  let C: string;
  let person: string;
  const open: pg.PoolClient[] = [];

  /** An owner session with a transaction open (READ COMMITTED unless said otherwise). */
  const begin = async (isolation = "read committed"): Promise<pg.PoolClient> => {
    const c = await pgx.adminPool.connect();
    open.push(c);
    await c.query(`begin isolation level ${isolation}`);
    return c;
  };
  const end = async (c: pg.PoolClient, how: "commit" | "rollback" = "commit"): Promise<void> => {
    await c.query(how);
    c.release();
    open.splice(open.indexOf(c), 1);
  };
  const pass = async (c: pg.PoolClient, org: string): Promise<string | null> => {
    const r = await c.query<{ at: Date | null }>("select erasure_pass($1::uuid) as at", [org]);
    return r.rows[0]?.at?.toISOString() ?? null;
  };
  const lock = (c: pg.PoolClient, org: string) => c.query("select erasure_lock($1::uuid)", [org]);
  const request = async (c: pg.PoolClient | pg.Pool, orgs: string[]): Promise<string> => {
    const r = await c.query<{ id: string }>(
      `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
       values (gen_random_uuid(), $1::uuid, $2::uuid[], $3, 'operator Đ', 'customer asked', '{"actions":2}'::jsonb)
       returning id`,
      [person, orgs, SHA],
    );
    return r.rows[0]?.id ?? "";
  };
  const mark = (c: pg.PoolClient | pg.Pool, org: string, req: string, at = ERASED_AT) =>
    c.query(
      `insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       values ($1::uuid, $2::timestamptz, $3::uuid)`,
      [org, at, req],
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
    C = await createOrg(pgx.admin, "C");
    const p = await pgx.adminPool.query<{ id: string }>(
      "insert into people (id, email) values (gen_random_uuid(), 'erased-person@example.test') returning id",
    );
    person = p.rows[0]?.id ?? "";
  });
  afterAll(async () => {
    for (const c of [...open]) {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
    await pgx.close();
  });

  it("no runtime role reaches the record, the lock rows or the functions", async () => {
    for (const t of ["erasure_requests", "erasure_gates", "erasure_holds"]) {
      await expectDbError(
        withOrg(app, A, (tx) => tx.execute(sql.raw(`select 1 from ${t}`))),
        /permission denied/,
      );
      await expectDbError(
        withOrg(app, A, (tx) => tx.execute(sql.raw(`insert into ${t} default values`))),
        /permission denied/,
      );
    }
    await expectDbError(
      withOrg(app, A, (tx) => tx.execute(sql`select erasure_pass(${A}::uuid)`)),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, A, (tx) => tx.execute(sql`select erasure_lock(${A}::uuid)`)),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, A, (tx) =>
        tx.execute(
          sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
              values (${A}::uuid, now(), gen_random_uuid())`,
        ),
      ),
      /permission denied/,
    );
  });

  it("the record refuses a malformed row and is never changed, removed or truncated", async () => {
    const bad = async (column: string, value: string, pattern: RegExp) => {
      const cols: Record<string, string> = {
        org_ids: `array['${C}']::uuid[]`,
        email_sha256: `'${SHA}'`,
        requested_by: `'op'`,
        reason: `'asked'`,
        counts: `'{}'::jsonb`,
      };
      cols[column] = value;
      await expectDbError(
        pgx.admin.execute(
          sql.raw(
            `insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
             values (gen_random_uuid(), '${person}', ${cols.org_ids ?? ""}, ${cols.email_sha256 ?? ""},
                     ${cols.requested_by ?? ""}, ${cols.reason ?? ""}, ${cols.counts ?? ""})`,
          ),
        ),
        pattern,
      );
    };
    await bad("org_ids", "'{}'::uuid[]", /erasure_requests_org_ids/);
    await bad("email_sha256", "'erased-person@example.test'", /erasure_requests_email_sha256/);
    await bad("email_sha256", `'${SHA.toUpperCase()}'`, /erasure_requests_email_sha256/);
    await bad("requested_by", "'   '", /erasure_requests_requested_by/);
    await bad("requested_by", `'${"x ".repeat(101)}'`, /erasure_requests_requested_by/);
    await bad("reason", "''", /erasure_requests_reason/);
    await bad("reason", `'${"y ".repeat(101)}'`, /erasure_requests_reason/);
    await bad("counts", `'[1]'::jsonb`, /erasure_requests_counts/);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
            values (gen_random_uuid(), gen_random_uuid(), array[${C}]::uuid[], ${SHA}, 'op', 'asked', '{}'::jsonb)`,
      ),
      /foreign key/,
    );

    const id = await request(pgx.adminPool, [C]);
    await expectDbError(
      pgx.admin.execute(sql`update erasure_requests set reason = 'other' where id = ${id}::uuid`),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from erasure_requests where id = ${id}::uuid`),
      /append-only/,
    );
    await expectDbError(pgx.admin.execute(sql`truncate erasure_requests cascade`), /append-only/);
  });

  it("a tenant reads its own marker only; the marker is never changed, removed or truncated", async () => {
    const req = await request(pgx.adminPool, [C]);
    await mark(pgx.adminPool, C, req);
    const seen = (org: string) =>
      withOrg(app, org, (tx) =>
        queryRows<{ org_id: string; erased_at: string }>(
          tx,
          sql`select org_id, erased_at from org_content_erasures`,
        ),
      );
    const own = await seen(C);
    expect(own.map((r) => [r.org_id, new Date(r.erased_at).toISOString()])).toEqual([
      [C, ERASED_AT],
    ]);
    expect(await seen(A)).toEqual([]);
    expect(await seen(B)).toEqual([]);

    // One row per org, bound to a real request.
    await expectDbError(mark(pgx.adminPool, C, req), /org_content_erasures_pkey/);
    await expectDbError(
      pgx.adminPool.query(
        `insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         values ($1::uuid, now(), gen_random_uuid())`,
        [B],
      ),
      /foreign key/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`update org_content_erasures set erased_at = now() where org_id = ${C}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from org_content_erasures where org_id = ${C}::uuid`),
      /append-only/,
    );
    await expectDbError(pgx.admin.execute(sql`truncate org_content_erasures`), /append-only/);
    for (const t of ["erasure_gates", "erasure_holds"]) {
      await expectDbError(pgx.admin.execute(sql.raw(`truncate ${t}`)), /append-only/);
    }
  });

  it("a pass says whether the org is erased; another org's marker says nothing", async () => {
    const c = await begin();
    try {
      expect(await pass(c, C)).toBe(ERASED_AT);
      expect(await pass(c, A)).toBeNull();
      expect(await pass(c, B)).toBeNull();
      // A second pass of the same org in the same transaction is allowed (many content rows).
      expect(await pass(c, A)).toBeNull();
      expect(await pass(c, C)).toBe(ERASED_AT);
    } finally {
      await end(c);
    }
  });

  it("a lock runs under READ COMMITTED only; a pass and a lock name an org", async () => {
    for (const isolation of ["repeatable read", "serializable"]) {
      const d = await begin(isolation);
      try {
        await expectDbError(lock(d, A), /READ COMMITTED/);
      } finally {
        await end(d, "rollback");
      }
    }
    const c = await begin();
    try {
      await expectDbError(c.query("select erasure_pass(null)"), /names its organization/);
    } finally {
      await end(c, "rollback");
    }
    const d = await begin();
    try {
      await expectDbError(d.query("select erasure_lock(null)"), /names its organization/);
    } finally {
      await end(d, "rollback");
    }
  });

  it("a writer on an older snapshot never misses the marker: it fails to serialize, and sees it when retried", async () => {
    for (const isolation of ["repeatable read", "serializable"]) {
      const org = await createOrg(pgx.admin, `S-${isolation}`);
      const old = await begin(isolation);
      const eraser = await begin();
      try {
        // Its snapshot is taken here, before the erasure; a pass under this level works.
        expect(await pass(old, B)).toBeNull();
        await soon(lock(eraser, org));
        const req = await request(eraser, [org]);
        await mark(eraser, org, req);
        await end(eraser);
        await expectDbError(pass(old, org), /could not serialize access/);
        await end(old, "rollback");
        const retried = await begin(isolation);
        try {
          expect(await pass(retried, org)).toBe(ERASED_AT);
          expect(await pass(retried, org)).toBe(ERASED_AT);
        } finally {
          await end(retried, "rollback");
        }
      } finally {
        for (const c of [old, eraser]) if (open.includes(c)) await end(c, "rollback");
      }
    }
  });

  it("a marker written without the lock still waits for a writer under way; the hold row changes only once", async () => {
    const org = await createOrg(pgx.admin, "J");
    const writer = await begin();
    const careless = await begin();
    try {
      expect(await pass(writer, org)).toBeNull();
      const req = await request(careless, [org]);
      const marking = mark(careless, org, req);
      expect(await pending(marking)).toBe(true);
      await end(writer);
      await soon(marking);
      await end(careless);
    } finally {
      for (const c of [writer, careless]) if (open.includes(c)) await end(c, "rollback");
    }
    await expectDbError(
      pgx.admin.execute(sql`update erasure_holds set erased = false where org_id = ${org}::uuid`),
      /append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`update erasure_holds set erased = true where org_id = ${A}::uuid`),
      /marker|append-only/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from erasure_holds where org_id = ${org}::uuid`),
      /append-only/,
    );
  });

  it("every org has its lock rows from the start; a pass or a lock without them is refused", async () => {
    const rows = await pgx.adminPool.query<{ n: string }>(
      `select count(*) as n from organizations o
       where not exists (select 1 from erasure_gates g where g.org_id = o.id)
          or not exists (select 1 from erasure_holds h where h.org_id = o.id)`,
    );
    expect(rows.rows[0]?.n).toBe("0");
    const nobody = "00000000-0000-4000-8000-00000000dead";
    const c = await begin();
    try {
      await expectDbError(pass(c, nobody), /gate row of .* is missing/);
    } finally {
      await end(c, "rollback");
    }
    const d = await begin();
    try {
      await expectDbError(lock(d, nobody), /gate row of .* is missing/);
    } finally {
      await end(d, "rollback");
    }
  });

  it("the erasure waits for a writer under way; a writer that comes later waits and sees the marker", async () => {
    const org = await createOrg(pgx.admin, "D");
    const writer = await begin();
    const eraser = await begin();
    const late = await begin();
    const other = await begin();
    try {
      expect(await pass(writer, org)).toBeNull();
      const locking = lock(eraser, org);
      expect(await pending(locking)).toBe(true);
      // Tenant B is not held up by the erasure of another org.
      expect(await soon(pass(other, B))).toBeNull();
      await end(writer);
      await soon(locking);

      const latePass = pass(late, org);
      expect(await pending(latePass)).toBe(true);
      const req = await request(eraser, [org]);
      await mark(eraser, org, req, LATER);
      expect(await pending(latePass)).toBe(true);
      await end(eraser);
      // The marker was committed after `late` began: its pass still sees it (its own org's).
      expect(await soon(latePass)).toBe(LATER);
    } finally {
      for (const c of [writer, eraser, late, other]) if (open.includes(c)) await end(c, "rollback");
    }
  });

  it("a waiting erasure is not starved: a new writer queues behind it, a writer under way goes on", async () => {
    const org = await createOrg(pgx.admin, "E");
    const writer = await begin();
    const eraser = await begin();
    const newcomer = await begin();
    const second = await begin();
    const elsewhere = await begin();
    try {
      expect(await pass(writer, org)).toBeNull();
      // Writers of one org do not wait for each other.
      expect(await soon(pass(second, org))).toBeNull();
      await end(second);
      expect(await pass(elsewhere, B)).toBeNull();
      const locking = lock(eraser, org);
      expect(await pending(locking)).toBe(true);
      // A first pass of another transaction must not overtake the waiting erasure.
      const queued = pass(newcomer, org);
      expect(await pending(queued)).toBe(true);
      // Nor one that has passed for another org only: the mark is per org.
      const crossing = pass(elsewhere, org);
      expect(await pending(crossing)).toBe(true);
      // The writer under way writes more content: no wait behind the erasure (that would be a
      // cycle: the erasure waits for this very transaction).
      expect(await soon(pass(writer, org))).toBeNull();
      expect(await soon(pass(writer, org))).toBeNull();
      expect(await pending(locking, 200)).toBe(true);
      await end(writer);
      await soon(locking);
      expect(await pending(queued, 200)).toBe(true);
      await end(eraser, "rollback");
      // The erasure gave up: nothing was erased.
      expect(await soon(queued)).toBeNull();
      expect(await soon(crossing)).toBeNull();
    } finally {
      for (const c of [writer, eraser, newcomer, second, elsewhere]) {
        if (open.includes(c)) await end(c, "rollback");
      }
    }
  });

  it("a pass in a savepoint that is rolled back holds nothing afterwards", async () => {
    const org = await createOrg(pgx.admin, "F");
    const writer = await begin();
    const eraser = await begin();
    try {
      await writer.query("savepoint s");
      expect(await pass(writer, org)).toBeNull();
      await writer.query("rollback to savepoint s");
      await soon(lock(eraser, org));
      // Its next pass is a first pass again: it waits at the gate, it does not slip through.
      const again = pass(writer, org);
      expect(await pending(again)).toBe(true);
      const req = await request(eraser, [org]);
      await mark(eraser, org, req);
      await end(eraser);
      expect(await soon(again)).toBe(ERASED_AT);
    } finally {
      for (const c of [writer, eraser]) if (open.includes(c)) await end(c, "rollback");
    }
  });

  it("a session that forges the 'passed' mark still waits for the erasure and sees the marker", async () => {
    const org = await createOrg(pgx.admin, "G");
    const eraser = await begin();
    const forger = await begin();
    try {
      await soon(lock(eraser, org));
      const forged = await forger.query<{ ok: boolean }>(
        `select pg_try_advisory_xact_lock_shared($1::int,
           hashtext(pg_current_xact_id()::text || ':' || $2::text)) as ok`,
        [MARK_CLASS, org],
      );
      expect(forged.rows[0]?.ok).toBe(true);
      const sneaking = pass(forger, org);
      expect(await pending(sneaking)).toBe(true);
      const req = await request(eraser, [org]);
      await mark(eraser, org, req);
      await end(eraser);
      expect(await soon(sneaking)).toBe(ERASED_AT);
    } finally {
      for (const c of [eraser, forger]) if (open.includes(c)) await end(c, "rollback");
    }
  });

  it("an erasure is refused in a transaction that already wrote content of the org", async () => {
    const org = await createOrg(pgx.admin, "H");
    const c = await begin();
    try {
      expect(await pass(c, org)).toBeNull();
      await expectDbError(lock(c, org), /erasure: not in a transaction that passed/);
    } finally {
      await end(c, "rollback");
    }
    // And the other way round: the transaction that holds the lock reads the marker without
    // waiting for itself.
    const d = await begin();
    try {
      await soon(lock(d, org));
      await soon(lock(d, org));
      expect(await soon(pass(d, org))).toBeNull();
    } finally {
      await end(d, "rollback");
    }
  });

  it("two erasures of one org queue; the lock gives up within lock_timeout and leaves nothing", async () => {
    const org = await createOrg(pgx.admin, "I");
    const first = await begin();
    const second = await begin();
    const writer = await begin();
    try {
      await soon(lock(first, org));
      await second.query("set local lock_timeout = '300ms'");
      await expectDbError(soon(lock(second, org)), /lock timeout|canceling statement/);
      await end(second, "rollback");
      await end(first, "rollback");
      expect(await soon(pass(writer, org))).toBeNull();
    } finally {
      for (const c of [first, second, writer]) if (open.includes(c)) await end(c, "rollback");
    }
  });
});
