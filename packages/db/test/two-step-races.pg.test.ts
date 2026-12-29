// REAL POSTGRES: sign_in_core re-reads the person under its lock, and second_step_try takes its
// time after the ticket's lock (ADR-041). Two accounts, two people each test.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, createMagicLink } from "../src/index.js";
import * as schema from "../src/schema.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));
const KEY = "connector-v1";
const tenCodes = () => Array.from({ length: 10 }, () => randomBytes(44));
const pgBytes = (b: Buffer[]) => `{${b.map((x) => `"\\\\x${x.toString("hex")}"`).join(",")}}`;

interface Enrolled {
  person: string;
  account: string;
  ticket: { ticket: string; browser: string };
}

describePg("two-step races with the person and ticket locks (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;

  const one = async <T extends Record<string, unknown>>(q: SQL) => (await queryRows<T>(auth, q))[0];

  const first = async (email: string) => {
    const tokenHash = fresh();
    await queryRows(pgx.admin, sql`delete from magic_link_tokens where email = ${email}`);
    await createMagicLink(auth, {
      email,
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const ticket = fresh();
    const browser = fresh();
    const secret = fresh();
    const r = await one<{
      session_id: string | null;
      org_id: string;
      person_id: string;
      ticket_id: string | null;
    }>(
      sql`select * from sign_in_first_step(${tokenHash}, ${secret}, ${hash("ip")}, interval '1 hour',
            1000, 5000000, 'USD', null, ${ticket}, ${browser})`,
    );
    if (r === undefined) throw new Error("no first step");
    return { ...r, ticket, browser, secret };
  };
  const tryTicket = (t: { ticket: string; browser: string }) =>
    one<{ status: string }>(
      sql`select * from second_step_try(${t.ticket}, ${t.browser}, 'verify', 'app')`,
    );

  /** A person with the step on, a live ticket and all three try counters. */
  const enrolled = async (email: string): Promise<Enrolled> => {
    const s = await first(email);
    if (s.session_id === null) throw new Error("held at sign-up");
    const pending = randomBytes(60);
    await queryRows(
      auth,
      sql`select two_step_begin(${s.session_id}::uuid, ${s.secret}, ${pending}, ${KEY}, null::bigint, null::int)`,
    );
    await queryRows(
      auth,
      sql`select * from two_step_code_try(${s.session_id}::uuid, ${s.secret}, 'pending')`,
    );
    // §2.8: the confirming session is replaced; the app try below runs in its replacement.
    const next = fresh();
    const made = await one<{ id: string | null }>(
      sql`select two_step_confirm(${s.session_id}::uuid, ${s.secret}, ${next}, ${pending},
            floor(extract(epoch from clock_timestamp()) / 30)::bigint,
            ${pgBytes(tenCodes())}::bytea[], ${KEY}) as id`,
    );
    expect(made?.id ?? null).not.toBeNull();
    await queryRows(
      auth,
      sql`select * from two_step_code_try(${made?.id ?? null}::uuid, ${next}, 'app')`,
    );
    const f = await first(email);
    expect((await tryTicket(f))?.status).toBe("ok");
    const [o] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select parent_org_id as id from organizations where id = ${s.org_id}::uuid`,
    );
    if (!o) throw new Error("no account org");
    return { person: s.person_id, account: o.id, ticket: f };
  };

  const waits = async (pid: number) => {
    for (let i = 0; i < 100; i++) {
      const [r] = await queryRows<{ w: string | null }>(
        pgx.admin,
        sql`select wait_event_type as w from pg_stat_activity where pid = ${pid}`,
      );
      if (r?.w === "Lock") return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 4 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("a sign-in that waited for an erasure's lock on the person gets no session and no signed_in", async () => {
    for (const email of ["r1@alpha.example", "r2@bravo.example"]) {
      const s = await first(email);
      expect(s.session_id).not.toBeNull();
    }
    const [p] = await queryRows<{ id: string; user_id: string }>(
      pgx.admin,
      sql`select p.id, u.id as user_id from people p join users u on u.person_id = p.id
           where p.email = 'r1@alpha.example'`,
    );
    if (!p) throw new Error("no person");
    const count = async () =>
      (
        await queryRows<{ s: number; e: number }>(
          pgx.admin,
          sql`select (select count(*)::int from sessions where person_id = ${p.id}::uuid) as s,
                     (select count(*)::int from auth_events where user_id = ${p.user_id}::uuid
                        and kind = 'signed_in') as e`,
        )
      )[0];
    const before = await count();
    const tokenHash = fresh();
    await createMagicLink(auth, {
      email: "r1@alpha.example",
      tokenHash,
      ipHmac: hash("ip"),
      ttlSeconds: 900,
      maxLive: 3,
    });
    const c1 = await pgx.adminPool.connect();
    const c2 = await authPool.connect();
    try {
      await c1.query("begin");
      // The erasure's lock first (a lock only: the sign-in's first look still finds the person
      // live and then waits on its own lock of the person), the deletion while it waits.
      await c1.query("select 1 from people where id = $1::uuid for update", [p.id]);
      const pid = (await c2.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
      const signIn = c2.query<{ session_id: string | null }>(
        `select * from sign_in_first_step($1, $2, $3, interval '1 hour', 1000, 5000000, 'USD',
           null, $4, $5)`,
        [tokenHash, fresh(), hash("ip"), fresh(), fresh()],
      );
      expect(await waits(pid ?? -1)).toBe(true);
      await c1.query("update people set deleted_at = clock_timestamp() where id = $1::uuid", [
        p.id,
      ]);
      await c1.query("commit");
      const r = await signIn;
      expect(r.rows.filter((x) => x.session_id !== null)).toEqual([]);
    } finally {
      c1.release();
      c2.release();
    }
    expect(await count()).toEqual(before);
    // The other account still signs in.
    expect((await first("r2@bravo.example")).session_id).not.toBeNull();
  });

  it("a try that waited on the ticket's lock is judged at the time it runs (the ticket expired meanwhile)", async () => {
    const P = await enrolled("t1@alpha.example");
    const Q = await enrolled("t2@bravo.example");
    const c1 = await pgx.adminPool.connect();
    const c2 = await authPool.connect();
    try {
      await c1.query("begin");
      await c1.query(
        "update second_step_tickets set expires_at = clock_timestamp() + interval '1 second' where ticket_hash = $1",
        [P.ticket.ticket],
      );
      const pid = (await c2.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
      const tried = c2.query<{ status: string }>(
        "select * from second_step_try($1, $2, 'verify', 'app')",
        [P.ticket.ticket, P.ticket.browser],
      );
      expect(await waits(pid ?? -1)).toBe(true);
      await new Promise((res) => setTimeout(res, 1500));
      await c1.query("commit");
      expect((await tried).rows[0]?.status).toBe("invalid");
    } finally {
      c1.release();
      c2.release();
    }
    expect((await tryTicket(Q.ticket))?.status).toBe("ok");
  });
});
