// REAL POSTGRES, R4-6 (ADR-034 §9 point 2, proposed): the channel of a confirmation is stored. The
// migration runs on a database that has confirmations and withdrawals of both sides, of two orgs; what
// each of them is signed with stays the same, byte for byte, also after the writer says another word.
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/index.js";
import { describePg } from "./pg.js";

const url = process.env.DATABASE_URL ?? "";
const NAME = "_confirmation_channel";
const ORGS = [randomUUID(), randomUUID()] as const;

describePg("the stored channel of a confirmation (real Postgres)", () => {
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  const root = new pg.Client({ connectionString: url });
  let db: pg.Pool;
  let folder: string;
  let was: { id: string; payload: string; row: string }[];

  /** What each row is signed with, and its columns but for the new one. */
  const now = async () =>
    (
      await db.query<{ id: string; payload: string; row: string }>(
        `select id, receipt_jcs(confirmation_payload_core(id)) as payload, (to_jsonb(c) - 'channel')::text as row
           from receipt_confirmations c order by id`,
      )
    ).rows;
  /** A row with its parents left out (the triggers are off, and so are the foreign keys). */
  const put = async (org: string, party: "agency" | "client", withdraws: string | null = null) => {
    const id = randomUUID();
    const c = await db.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await c.query(
        `insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256,
           party, withdraws, user_id, request_id, confirmed_at)
         values ($1, $2, $3, 1, $4, $5, $6, $7, $8, now())`,
        [
          id,
          org,
          randomUUID(),
          randomBytes(32),
          party,
          withdraws,
          party === "agency" ? randomUUID() : null,
          party === "client" ? randomUUID() : null,
        ],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
    return id;
  };

  beforeAll(async () => {
    await root.connect();
    await root.query(`create database ${name}`);
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${name}`;
    db = new pg.Pool({ connectionString: dbUrl.toString(), max: 2 });
    db.on("error", () => undefined);
    folder = mkdtempSync(join(tmpdir(), "mig-"));
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    const file = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag.endsWith(NAME));
    if (at < 1) throw new Error(`no migration ends with ${NAME}`);
    journal.entries = journal.entries.slice(0, at);
    writeFileSync(file, JSON.stringify(journal));
    await migrate(drizzle(db), { migrationsFolder: folder });
    for (const org of ORGS)
      for (const party of ["agency", "client"] as const)
        await put(org, party, await put(org, party));
    was = await now();
    await migrate(drizzle(db), { migrationsFolder: MIGRATIONS_FOLDER });
  });
  afterAll(async () => {
    rmSync(folder, { recursive: true, force: true });
    await db.end();
    await root.query(`drop database ${name} with (force)`);
    await root.end();
  });

  it("the migration changes no row and no signed byte, and stores the channel each one is signed with", async () => {
    expect(was).toHaveLength(8);
    expect(await now()).toEqual(was);
    const { rows } = await db.query<{ party: string; channel: string; n: number }>(
      "select party, channel, count(*)::int as n from receipt_confirmations group by 1, 2 order by 1",
    );
    expect(rows).toEqual([
      { party: "agency", channel: "session", n: 4 },
      { party: "client", channel: "email_link", n: 4 },
    ]);
  });

  it("the writer's switch gives new rows the new word and leaves the bytes of the old ones", async () => {
    const c = await db.connect();
    try {
      await c.query("begin");
      const { rows } = await c.query<{ d: string }>(
        "select pg_get_functiondef('receipt_confirmations_channel()'::regprocedure) as d",
      );
      const next = rows[0]?.d.replace("'email_link'", "'agency_registered_email'") ?? "";
      expect(next).toContain("'agency_registered_email'");
      await c.query(next);
      // As a copy of a table is loaded: the triggers are off, but for this one.
      await c.query("set local session_replication_role = replica");
      const [id, old] = [randomUUID(), randomUUID()];
      const insert = (row: string, channel: string | null) =>
        c.query(
          `insert into receipt_confirmations (id, org_id, action_id, receipt_version, receipt_payload_sha256,
             party, request_id, confirmed_at, channel)
           values ($1, $2, $3, 1, $4, 'client', $5, now(), $6)`,
          [row, ORGS[0], randomUUID(), randomBytes(32), randomUUID(), channel],
        );
      await insert(id, null);
      await insert(old, "email_link");
      const said = await c.query<{ id: string; c: string; payload: string }>(
        `select id, confirmation_payload_core(id)->>'channel' as c,
                receipt_jcs(confirmation_payload_core(id)) as payload from receipt_confirmations order by id`,
      );
      expect(said.rows.find((r) => r.id === id)?.c).toBe("agency_registered_email");
      // a copied row keeps the channel it was signed with
      expect(said.rows.find((r) => r.id === old)?.c).toBe("email_link");
      expect(said.rows.filter((r) => r.id !== id && r.id !== old).map((r) => r.payload)).toEqual(
        was.map((r) => r.payload),
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it.each([
    ["agency", "email_link"],
    ["agency", "agency_registered_email"],
    ["client", "session"],
    ["client", "sms"],
  ])("no row of the %s has the channel %s", async (party, channel) => {
    const c = await db.connect();
    try {
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      await expect(
        c.query("update receipt_confirmations set channel = $2 where party = $1", [party, channel]),
      ).rejects.toMatchObject({ code: "23514", constraint: "receipt_confirmations_channel" });
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});
