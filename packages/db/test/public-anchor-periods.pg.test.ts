// REAL POSTGRES: public_anchor_periods (ADR-035 §6.1), the days of `GET /public/anchors`, read as the API
// role. Batches, events, leaves and timestamps are written as the tables' owner. Tenants A and B, a site
// each (anchor-leaf-fixtures), with receipts in the same days.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PublicAnchorPeriod } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type AnchorLeafWorld, anchorLeafWorld } from "./anchor-leaf-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const evidence = { block: 46_000_000, block_time: "2026-12-17T00:16:04Z", read_at: "2026-12-17T00:20:00Z" }; // prettier-ignore
type Day = { period: string; tree_size: number; root: Buffer; chains: unknown; stamp: unknown; token: Buffer | null }; // prettier-ignore

describePg("public_anchor_periods (real Postgres)", () => {
  let pgx: FreshPostgres;
  let x: AnchorLeafWorld;
  let seq = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    x = await anchorLeafWorld(pgx, "Periods");
    expect(x.ten.A.site).not.toBe(x.ten.B.site);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    await x.raw(async (c) => {
      for (const t of ["receipt_anchor_timestamp_events", "receipt_anchor_timestamps"])
        await c.query(`delete from ${t}`);
    });
    await x.clear();
    seq = 0;
  });

  /** As the API role: its pool, no org set (the routes are public). */
  const days = (before: string | null, limit: number | null) =>
    queryRows<Day>(pgx.app, sql`select * from public_anchor_periods(${before}::date, ${limit}::integer)`); // prettier-ignore
  const periodOf = async (batch: string) =>
    (await x.q<{ p: string }>("select period::text as p from receipt_anchor_batches where id = $1", [batch])).rows[0]?.p ?? ""; // prettier-ignore
  /** A chain's event of `batch`; `anchored` and `unknown` name an attempt, whose tx id is returned. */
  const event = async (batch: string, state: "pending" | "anchored" | "unknown", chain = BASE) => {
    seq++;
    const [attempt, tx] = [randomUUID(), `0x${randomBytes(32).toString("hex")}`];
    await x.raw(async (c) => {
      if (state !== "pending")
        await c.query(
          `insert into receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx, tx_id, nonce, made_by)
           values ($1, $2, $3, $4::integer, $5, '\\x01', $6, $4::integer, 'worker')`,
          [attempt, batch, chain, seq, `0x${"a".repeat(40)}`, tx],
        );
      await c.query(
        `insert into receipt_anchor_events (id, batch_id, chain, seq, state, attempt_id, evidence, made_by)
         values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'worker')`,
        [batch, chain, seq, state, state === "pending" ? null : attempt, state === "anchored" ? evidence : null], // prettier-ignore
      );
    });
    return tx;
  };
  /** A row shaped as the route shapes it, as anchorEntries does (entries.ts), then parsed by the contract. */
  const shaped = (d: Day) => {
    const stamp = d.stamp as { gen_time: string | null } | null;
    const period = {
      period: d.period,
      tree_size: d.tree_size,
      root: d.root.toString("hex"),
      // RFC 3339 UTC with milliseconds
      chains: (d.chains as { block_time: string | null }[]).map((c) => ({ ...c, block_time: c.block_time === null ? null : new Date(c.block_time).toISOString() })), // prettier-ignore
      // no stamp is no `timestamp` key (ADR-035 §6.2)
      ...(stamp === null ? {} : { timestamp: { ...stamp, gen_time: stamp.gen_time === null ? null : new Date(stamp.gen_time).toISOString() } }), // prettier-ignore
    };
    const parsed = PublicAnchorPeriod.parse(period);
    expect(parsed).toEqual(period);
    return parsed;
  };
  /** Both tenants' receipts in `batch`, at leaves 1 and 2. */
  const both = async (batch: string) => {
    for (const [k, i] of [
      ["A", 1],
      ["B", 2],
    ] as const) {
      const signature = await x.signReceipt(k, 2);
      await x.receiptLeaf({ org: x.ten[k].org, signature, action: x.ten[k].action, batch }, i);
    }
  };

  it("gives each day with a chain's record, newest first, as the contract's period, and nothing of a tenant", async () => {
    const [one, two, bare] = [await x.ownerBatch(), await x.ownerBatch(), await x.ownerBatch()];
    for (const b of [one, two, bare]) await both(b);
    const tx = await event(one, "anchored");
    await event(two, "pending");
    const token = randomBytes(300);
    await x.raw((c) =>
      c.query(
        `insert into receipt_anchor_timestamps (id, batch_id, attempt, nonce, job_id, outcome, token, token_sha256, gen_time, tsa, made_by)
         values (gen_random_uuid(), $1, 1, $2, gen_random_uuid(), 'stamped', $3, $4, '2026-12-17T00:30:00.123Z', 'TSA Example', 'worker')`,
        [one, randomBytes(8), token, createHash("sha256").update(token).digest()],
      ),
    );
    const got = await days(null, 25);
    // `bare` has no chain's record: not listed
    expect(got.map((d) => d.period)).toEqual([await periodOf(two), await periodOf(one)]);
    const [newer, older] = got;
    expect(Object.keys(newer ?? {}).sort()).toEqual(["chains", "period", "root", "stamp", "token", "tree_size"]); // prettier-ignore
    expect(older?.chains).toEqual([{ chain: BASE, status: "anchored", tx, block: "46000000", block_time: "2026-12-17T00:16:04Z" }]); // prettier-ignore
    expect(older?.token?.equals(token)).toBe(true);
    expect(newer?.stamp).toBeNull();
    // each row is its batch's own root and size, and parses as the contract's period
    const batchRow = await x.q<{ p: string; root: Buffer; n: number }>("select period::text as p, root, tree_size as n from receipt_anchor_batches"); // prettier-ignore
    for (const d of got) {
      const b = batchRow.rows.find((r) => r.p === d.period);
      expect([d.root.toString("hex"), d.tree_size]).toEqual([b?.root.toString("hex"), b?.n]);
    }
    const all = got.map(shaped);
    // nothing of either tenant: no org, site, action, leaf, salt, path or batch id in the answer
    // (bytes as hex: JSON.stringify would call Buffer's toJSON before any replacer)
    const text = JSON.stringify([all, got.map((d) => d.token?.toString("hex") ?? null)]);
    const secret = await x.q<{ v: string }>(
      `select org_id::text as v from receipt_anchor_leaves union all select action_id::text from receipt_anchor_leaves
       union all select encode(salt, 'hex') from receipt_anchor_leaves union all select encode(path, 'hex') from receipt_anchor_leaves
       union all select encode(leaf_hash, 'hex') from receipt_anchor_leaves union all select id::text from receipt_anchor_batches`,
    ); // prettier-ignore
    expect(secret.rows.length).toBeGreaterThan(10);
    for (const s of [
      ...secret.rows.map((r) => r.v),
      x.ten.A.org,
      x.ten.B.org,
      x.ten.A.site,
      x.ten.B.site,
    ])
      expect(text).not.toContain(s);
  });

  it("gives every state of ADR-035 §6.2 in the contract's shape: two chains, unknown, timestamp pending and failed", async () => {
    const [pend, fail] = [await x.ownerBatch(), await x.ownerBatch()];
    for (const b of [pend, fail]) {
      await both(b);
      await event(b, "unknown");
      await event(b, "pending", SOLANA);
    }
    for (const [b, state] of [[pend, "pending"], [fail, "failed"]] as const)
      await x.raw((c) => c.query("insert into receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by) values (gen_random_uuid(), $1, 1, $2, 1, 'worker')", [b, state])); // prettier-ignore
    const got = (await days(null, 25)).map(shaped);
    expect(got.map((d) => [d.period, d.chains.map((c) => [c.chain, c.status, c.tx]), d.timestamp?.status])).toEqual([
      [await periodOf(fail), [[BASE, "unknown", null], [SOLANA, "pending", null]], "failed"],
      [await periodOf(pend), [[BASE, "unknown", null], [SOLANA, "pending", null]], "pending"],
    ]); // prettier-ignore
  });

  it("before is strict, limit counts listed days only, and a limit off 1 to 100 is refused", async () => {
    const b = [
      await x.ownerBatch(),
      await x.ownerBatch(),
      await x.ownerBatch(),
      await x.ownerBatch(),
    ];
    for (const id of [b[0], b[1], b[3]]) await event(id ?? "", "pending");
    const p = await Promise.all(b.map((id) => periodOf(id)));
    // b[2] has no record; limit 2 still gives two listed days
    expect((await days(null, 2)).map((d) => d.period)).toEqual([p[3], p[1]]);
    expect((await days(p[3] ?? "", 25)).map((d) => d.period)).toEqual([p[1], p[0]]);
    expect((await days(p[1] ?? "", 1)).map((d) => d.period)).toEqual([p[0]]);
    expect(await days(p[0] ?? "", 25)).toEqual([]);
    for (const limit of [0, -1, 101, null])
      await expectDbError(days(null, limit), /limit is 1 to 100/);
    expect(await days(null, 100)).toHaveLength(3);
  });

  it("only the app role (and roles in it) may call it; the tables behind it stay closed", async () => {
    const { rows } = await x.q<{ r: string }>(
      `select r.rolname as r from pg_roles r
        where r.rolname like 'levyrail%' and has_function_privilege(r.oid, 'public_anchor_periods(date, integer)', 'EXECUTE')
        order by 1`,
    );
    const callers = rows.map((r) => r.r);
    expect(callers).toContain("levyrail_app");
    for (const r of callers)
      expect((await x.q<{ m: boolean }>("select pg_has_role($1, 'levyrail_app', 'MEMBER') as m", [r])).rows[0]?.m).toBe(true); // prettier-ignore
    const pub = await x.q<{ ok: boolean }>(
      "select has_function_privilege('public', 'public_anchor_periods(date, integer)', 'EXECUTE') as ok",
    );
    expect(pub.rows[0]?.ok).toBe(false);
    for (const t of ["receipt_anchor_events", "receipt_anchor_attempts", "receipt_anchor_timestamps", "receipt_anchor_timestamp_events"]) // prettier-ignore
      await expectDbError(queryRows(pgx.app, sql`select 1 from ${sql.identifier(t)} limit 1`), /permission denied/); // prettier-ignore
  });
});
