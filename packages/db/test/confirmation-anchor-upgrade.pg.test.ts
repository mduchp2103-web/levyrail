// REAL POSTGRES: the migrations of the confirmations' anchors (from the leaves' table to the queue of an
// anchored day) run for real, in one transaction, on a database that already holds anchored days of two
// orgs, their slots, a signed confirmation and a signed list's job. They change no row that exists; the
// confirmations signed before them come in the next day's input; a day from before asks for the lists.
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/index.js";
import * as schema from "../src/schema.js";
import { anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg } from "./pg.js";

const url = process.env.DATABASE_URL ?? "";
const FIRST = "_confirmation_anchor_leaves";
const BASE = "eip155:8453";

/** A copy of the migrations folder that stops before the leaves' table, whatever its number. */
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

describePg("the confirmations' anchor migrations on a database with rows (real Postgres)", () => {
  it("change no existing row, take the confirmations signed before, and queue a day from before", async () => {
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
    const [adminPool, appPool, workerPool] = [
      pool(),
      pool("levyrail_app"),
      pool("levyrail_worker"),
    ];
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
      const x = await anchorLeafWorld(pgx, "UpLeaf");
      const day = await x.ownerBatch();
      const receipts: string[] = [];
      const waiting: string[] = [];
      for (const [i, k] of (["A", "B"] as const).entries()) {
        const { org, action } = x.ten[k];
        const signature = await x.signReceipt(k, 3);
        await x.receiptLeaf({ org, signature, action, batch: day }, 2 * i);
        const v = await x.signVerification(k, 3);
        const own = { org, signature: v.id, verification: v.verification, batch: day };
        await x.verificationLeaf(own, { leafIndex: 2 * i + 1 });
        receipts.push(action, v.verification);
        const [confirmation, signed] = [randomUUID(), randomUUID()];
        await x.raw(async (c) => {
          await c.query(
            `insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256, party, user_id, confirmed_at)
             values ($1, $2, $3, 1, sha256('r'), 'agency', $4, now() - interval '3 days')`,
            [confirmation, org, action, x.ten[k].user],
          );
          await c.query(
            `insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature, signed_at)
             values ($1, $2, $3, $4, '{}', sha256('{}'), $5, now() - interval '3 days')`,
            [signed, org, confirmation, x.kid, randomBytes(64)],
          );
          await c.query(
            `insert into evidence_pack_sign_jobs (id, org_id, action_id, audience, run_after, created_at)
             values (gen_random_uuid(), $1, $2, 'private', now() + interval '1 hour', now())`,
            [org, action],
          );
        });
        waiting.push(signed);
      }
      // the fixtures' receipts are open; a signed one has ended, and only those have lists
      await x.raw(async (c) => {
        await c.query("update actions set sandbox = false, execution_status = 'SUCCEEDED'");
        await c.query("update verifications set state = 'done', verdict = 'VERIFIED', decided_at = now()"); // prettier-ignore
      });
      const event = (state: string, evidence: object | null) =>
        x.raw((c) =>
          c.query(
            `insert into receipt_anchor_events (id, batch_id, chain, seq, state, evidence, attempt_id, made_by)
             values (gen_random_uuid(), $1, $2, (select count(*) + 1 from receipt_anchor_events), $3, $4, $5, 'worker')`,
            [day, BASE, state, evidence, evidence === null ? null : randomUUID()],
          ),
        );
      await event("pending", null);

      const old = (
        await adminPool.query<{ t: string }>(
          "select relname as t from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1",
        )
      ).rows.map((r) => r.t);
      /** Each table's row count and a hash of its rows, without the columns that later migrations add (#1401, ADR-038). */
      const contents = async () => {
        const out: Record<string, string> = {};
        for (const t of old.filter((x) => x !== "erasure_columns")) {
          const r = await adminPool.query<{ c: string }>(
            `select count(*) || ' ' || coalesce(md5(string_agg(md5(j), '' order by md5(j))), '') as c from (select (to_jsonb(t) - ARRAY['untrusted_from','public_check_id','public_check_url','check_secret_sha256']${t === "receipt_confirmations" ? " - 'channel'" : ""})::text as j from "${t}" t) x`,
          );
          out[t] = r.rows[0]?.c ?? "";
        }
        return out;
      };
      const was = await contents();
      for (const t of [
        "anchor_leaf_slots",
        "receipt_anchor_leaves",
        "verification_anchor_leaves",
        "confirmation_signatures",
        "receipt_anchor_events",
        "evidence_pack_sign_jobs",
      ])
        // prettier-ignore
        expect(was[t], `${t} has rows`).not.toMatch(/^0 /);

      await migrate(drizzle(adminPool), { migrationsFolder: MIGRATIONS_FOLDER });
      expect(await contents()).toEqual(was);

      // signed before the upgrade, with no leaf yet: the next day takes them, of both orgs
      const next = await x.q<{ id: string }>("select signature_id as id from anchor_eligible_leaves() where kind = 'confirmation'"); // prettier-ignore
      expect(next.rows.map((r) => r.id).sort()).toEqual([...waiting].sort());
      const shown = await x.q<{ s: string }>("select chains -> 0 ->> 'status' as s from anchor_records(array[$1::uuid])", [day]); // prettier-ignore
      expect(shown.rows).toEqual([{ s: "pending" }]);

      // the day from before is anchored now: with the triggers on, as the worker's functions write it
      await x.q("alter table receipt_anchor_events enable always trigger evidence_packs_anchored");
      await event("anchored", {});
      const jobs = await x.q<{ org: string; id: string; due: boolean }>(
        "select org_id as org, coalesce(action_id, verification_id) as id, run_after <= now() as due from evidence_pack_sign_jobs where status = 'queued'",
      );
      // two private lists for each receipt; the one that waited an hour goes now
      expect(jobs.rows.map((j) => j.id).sort()).toEqual([...receipts, ...receipts].sort());
      expect(jobs.rows.every((j) => j.due)).toBe(true);
      for (const k of ["A", "B"] as const)
        expect(jobs.rows.filter((j) => j.org === x.ten[k].org)).toHaveLength(4);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await Promise.all([appPool.end(), workerPool.end(), adminPool.end()]);
      await root.query(`drop database ${name} with (force)`);
      await root.end();
    }
  });
});
