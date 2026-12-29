// REAL POSTGRES: an account's erasure takes the person's two-step rows with it (ADR-041 §3
// "Erasure", proposed): the step, its recovery codes, the sign-in tickets and the per-person try
// counters. Two accounts, two people; the other account keeps all of its rows.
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

describePg("erasure of the two-step rows (real Postgres)", () => {
  let pgx: FreshPostgres;
  let auth: Db;
  let authPool: pg.Pool;
  let P: Enrolled;
  let Q: Enrolled;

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

  const rows = async (e: Enrolled) => {
    const [r] = await queryRows<{
      steps: number;
      codes: number;
      tickets: number;
      buckets: string[];
    }>(
      pgx.admin,
      sql`select
            (select count(*)::int from person_second_steps where person_id = ${e.person}::uuid) as steps,
            (select count(*)::int from person_recovery_codes where person_id = ${e.person}::uuid) as codes,
            (select count(*)::int from second_step_tickets where person_id = ${e.person}::uuid) as tickets,
            array(select distinct split_part(bucket, ':', 1) from rate_limit_buckets
                   where split_part(bucket, ':', 2) = ${e.person} order by 1) as buckets`,
    );
    return r;
  };
  const erase = (person: string, dry: boolean) =>
    pgx.adminPool.query(
      "select * from erase_account($1::uuid, 'operator one', 'customer request #1', $2)",
      [person, dry],
    );

  const all = {
    steps: 1,
    codes: 10,
    tickets: 1,
    buckets: ["second_step", "second_step_confirm", "second_step_session"],
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 2 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    P = await enrolled("p@alpha.example");
    Q = await enrolled("q@bravo.example");
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      P.account,
    ]);
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("a dry run leaves every two-step row", async () => {
    await erase(P.person, true);
    expect(await rows(P)).toEqual(all);
    expect(await rows(Q)).toEqual(all);
  });

  it("the erased person's step, codes, tickets and counters go; the other account keeps its own", async () => {
    await erase(P.person, false);
    expect(await rows(P)).toEqual({ steps: 0, codes: 0, tickets: 0, buckets: [] });
    expect(await rows(Q)).toEqual(all);
    expect((await tryTicket(P.ticket))?.status).toBe("invalid");
    expect((await tryTicket(Q.ticket))?.status).toBe("ok");
  });
});
