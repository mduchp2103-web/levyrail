// REAL POSTGRES: the confirmation ledger's migrations run for real on a database that already holds
// rows of two orgs, as production does (every pending migration in one transaction). They change no
// row that exists; each new table is under row-level security and shows an org nothing of another; an
// erasure after the upgrade leaves no address, link or payload hash of the erased org (ADR-034 §3.2).
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER, withOrg } from "../src/index.js";
import * as schema from "../src/schema.js";
import { startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, queryRows } from "./pg.js";
import { verificationWorld } from "./verification-fixtures.js";

const url = process.env.DATABASE_URL ?? "";
const FIRST = "_receipt_confirmations";

/** A copy of the migrations folder that stops before the ledger's first migration, whatever its number. */
const before = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex((e) => e.tag.endsWith(FIRST));
  if (at < 1) throw new Error(`no migration ends with ${FIRST}`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(file, JSON.stringify(journal));
  return dir;
};

describePg("the confirmation migrations on a database with rows (real Postgres)", () => {
  it("change no existing row, keep the orgs apart, and an erasure clears the new tables", async () => {
    const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
    const root = new pg.Client({ connectionString: url });
    await root.connect();
    await root.query(`create database ${name}`);
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${name}`;
    const pool = (role?: string) => {
      const p = new pg.Pool({ connectionString: dbUrl.toString(), max: 4 });
      p.on("error", () => undefined);
      if (role !== undefined) p.on("connect", (c) => void c.query(`set role ${role}`));
      return p;
    };
    const adminPool = pool();
    const appPool = pool("levyrail_app");
    const workerPool = pool("levyrail_worker");
    const pgx: FreshPostgres = {
      admin: drizzle(adminPool, { schema }),
      adminPool,
      app: drizzle(appPool, { schema }),
      worker: drizzle(workerPool, { schema }),
      close: () => Promise.resolve(),
    };
    const folder = before();
    try {
      await migrate(drizzle(adminPool), { migrationsFolder: folder });
      const w = verificationWorld(pgx, "Up");
      const [A, B] = await w.pair();
      const actionOf = new Map<string, string>();
      for (const t of [A, B]) {
        actionOf.set(t.org, (await startDelegated(pgx.app, t, t.keys[0])).action);
        await w.create(t, {});
      }
      const person = await w.person(A, "owner");

      const tables = async () =>
        (
          await adminPool.query<{ t: string; rls: boolean }>(
            `select c.relname as t, c.relrowsecurity as rls from pg_class c
              where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`,
          )
        ).rows;
      const old = (await tables()).map((r) => r.t);
      /** Each table's row count and a hash of its rows, without the columns that a later migration adds (ADR-038). */
      const contents = async () => {
        const out: Record<string, string> = {};
        for (const t of old.filter((x) => x !== "erasure_columns")) {
          const r = await adminPool.query<{ c: string }>(
            `select count(*) || ' ' || coalesce(md5(string_agg(md5(j), '' order by md5(j))), '') as c from (select (to_jsonb(t) - ARRAY['public_check_id','public_check_url','check_secret_sha256'])::text as j from "${t}" t) x`,
          );
          out[t] = r.rows[0]?.c ?? "";
        }
        return out;
      };
      const was = await contents();
      for (const t of ["actions", "verifications", "users", "organizations"])
        expect(was[t], `${t} has rows`).not.toMatch(/^0 /);

      await migrate(drizzle(adminPool), { migrationsFolder: MIGRATIONS_FOLDER });
      expect(await contents()).toEqual(was);

      const made = (await tables()).filter((r) => !old.includes(r.t));
      expect(made.map((r) => r.t)).toEqual(
        expect.arrayContaining(["confirmation_events", "confirmation_requests", "receipt_confirmations"]), // prettier-ignore
      );
      expect(made.filter((r) => !r.rls)).toEqual([]);

      for (const t of [A, B]) {
        const action = actionOf.get(t.org) ?? "";
        await adminPool.query(
          `insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256,
             party, user_id, confirmed_at)
           values (gen_random_uuid(), $1, $2, 1, $3, 'agency', $4, now())`,
          [t.org, action, randomBytes(32), t.user],
        );
        await adminPool.query(
          `insert into confirmation_requests (id, org_id, action_id, receipt_version, requested_by_user_id,
             email, email_checked_at, token_hash, status, created_at, expires_at)
           values (gen_random_uuid(), $1, $2, 1, $3, 'client@example.test', now(), null, 'open', now(), now() + interval '7 days')`,
          [t.org, action, t.user],
        );
        await adminPool.query(
          "update confirmation_requests set token_hash = $2 where org_id = $1",
          [t.org, randomBytes(32).toString("hex")],
        );
      }
      for (const [me, other] of [
        [A, B],
        [B, A],
      ] as const) {
        // prettier-ignore
        const [n] = await withOrg(pgx.app, me.org, (tx) =>
          queryRows<{ mine: number; theirs: number }>(
            tx,
            sql`select count(*) filter (where org_id = ${me.org}::uuid)::int as mine,
                       count(*) filter (where org_id = ${other.org}::uuid)::int as theirs
                  from receipt_confirmations`,
          ),
        );
        expect(n).toEqual({ mine: 1, theirs: 0 });
        // A request holds the client's address: no session reads the table, its own org's included.
        await expectDbError(
          withOrg(pgx.app, me.org, (tx) => queryRows(tx, sql`select 1 from confirmation_requests`)),
          /permission denied/,
        );
      }

      await adminPool.query(
        `select erasure_apply((select person_id from users where id = $1), array[$2::uuid], 'ops', 'request', '{}'::jsonb)`,
        [person, A.org],
      );
      const left = async (org: string) =>
        (
          await adminPool.query(
            `select (select count(*)::int from confirmation_requests where org_id = $1 and (email is not null or token_hash is not null)) as requests,
                    (select count(*)::int from receipt_confirmations where org_id = $1 and receipt_payload_sha256 is not null) as hashes`,
            [org],
          )
        ).rows[0] as unknown;
      expect(await left(A.org)).toEqual({ requests: 0, hashes: 0 });
      expect(await left(B.org)).toEqual({ requests: 1, hashes: 1 });
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await appPool.end();
      await workerPool.end();
      await adminPool.end();
      await root.query(`drop database ${name} with (force)`);
      await root.end();
    }
  });
});
