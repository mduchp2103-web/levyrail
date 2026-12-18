// REAL POSTGRES: migration 0148 (ADR-028 §2.2, amended 18/12) run for real on a database that
// stops before it. A kill switch change that exists when it runs is complete: the worker sends it
// to nobody, not even to an endpoint that was made before the migration (an endpoint made later
// never receives earlier events). A change made after it is stored as usual.
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import {
  type Db,
  MIGRATIONS_FOLDER,
  kekFromBytes,
  registerWebhookEndpoint,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { tenant } from "./action-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { describePg, queryRows } from "./pg.js";

const url = process.env.DATABASE_URL ?? "";
const TAG = "0148_webhook_events_kill_switch";

/** A copy of the migrations folder that stops before `tag`. */
const migrationsBefore = (tag: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(
    0,
    journal.entries.findIndex((e) => e.tag === tag),
  );
  writeFileSync(file, JSON.stringify(journal));
  return dir;
};

describePg(
  "migration 0148 on a database with kill switch changes already stored (real Postgres)",
  () => {
    it("a change that exists before it sends no event; one made after it does", async () => {
      const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
      const root = new pg.Client({ connectionString: url });
      await root.connect();
      await root.query(`create database ${name}`);
      await root.end();
      const dbUrl = new URL(url);
      dbUrl.pathname = `/${name}`;
      const adminPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 4 });
      adminPool.on("error", () => undefined);
      const admin = drizzle(adminPool, { schema }) as unknown as Db;
      const appPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 3 });
      appPool.on("error", () => undefined);
      appPool.on("connect", (client) => {
        void client.query("set role levyrail_app");
      });
      const app = drizzle(appPool, { schema }) as unknown as Db;
      const workerPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 2 });
      workerPool.on("error", () => undefined);
      workerPool.on("connect", (client) => {
        void client.query("set role levyrail_worker");
      });
      const worker = drizzle(workerPool, { schema }) as unknown as Db;
      try {
        await migrate(admin as never, { migrationsFolder: migrationsBefore(TAG) });
        const org = await createOrg(admin, "Upgrade");
        const t = await withOrg(app, org, (tx) => tenant(tx, "Upgrade", 2, org));
        const person = await createUser(admin, org);
        const kek = kekFromBytes(randomBytes(32));
        const ep = await withOrg(app, org, (tx) =>
          registerWebhookEndpoint(
            tx,
            kek,
            org,
            "https://up.example/h",
            ["kill_switch.changed"],
            person,
          ),
        );
        // Two changes exist before 0148: the org's own and the operator's global one.
        const old = await queryRows<{ id: string }>(
          admin,
          sql`select id from set_global_kill_switch('on', 'ops:test', 'before')`,
        );
        const oldOrg = await withOrg(app, org, async (tx) => {
          const res: unknown = await tx.execute(
            sql`select id from set_kill_switch('org', null::uuid, 'on', ${t.user}::uuid, 'before')`,
          );
          return (res as { rows: { id: string }[] }).rows[0]?.id ?? "";
        });
        await migrate(admin as never, { migrationsFolder: MIGRATIONS_FOLDER });
        // Both are marked complete by the migration itself.
        const marks = await queryRows<{ done: boolean }>(
          admin,
          sql`select done from kill_switch_events_progress where switch_id in (${old[0]?.id ?? ""}::uuid, ${oldOrg}::uuid)`,
        );
        expect(marks).toEqual([{ done: true }, { done: true }]);
        expect(
          await queryRows(worker, sql`select store_kill_switch_events(100::integer) as r`),
        ).toEqual([{ r: false }]);
        expect(
          await queryRows(
            admin,
            sql`select id from outbox_events where event ->> 'type' = 'kill_switch.changed'`,
          ),
        ).toEqual([]);
        expect(ep.id).not.toBe("");
        // A change made after the migration is stored for that endpoint, once.
        const fresh = await withOrg(app, org, async (tx) => {
          const res: unknown = await tx.execute(
            sql`select id from set_kill_switch('org', null::uuid, 'off', ${t.user}::uuid, 'after')`,
          );
          return (res as { rows: { id: string }[] }).rows[0]?.id ?? "";
        });
        expect(
          await queryRows(worker, sql`select store_kill_switch_events(100::integer) as r`),
        ).toEqual([{ r: true }]);
        const got = await queryRows<{ id: string }>(
          admin,
          sql`select event ->> 'kill_switch_id' as id from outbox_events where event ->> 'type' = 'kill_switch.changed'`,
        );
        expect(got).toEqual([{ id: fresh }]);
      } finally {
        await workerPool.end();
        await appPool.end();
        await adminPool.end();
      }
    }, 60_000);
  },
);
