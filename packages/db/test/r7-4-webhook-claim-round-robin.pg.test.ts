// REAL POSTGRES, R7-4 (should-fix): `claim_due_deliveries` took due deliveries across orgs in due
// order, so one org's earlier backlog filled every batch (its in-flight cap is the batch size, 20)
// and another org's single event waited backlog/20 passes. The claim now takes each org's first due
// delivery, then each one's second, and so on; inside one org the due order is unchanged. Two orgs,
// each with its own endpoint.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type Db,
  claimDueDeliveriesAt,
  enqueueEvent,
  kekFromBytes,
  registerWebhookEndpoint,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
const t0 = new Date("2026-12-17T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

describePg("R7-4: one org's webhook backlog does not fill every claim (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;

  beforeEach(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterEach(async () => {
    await pgx.close();
  });

  /** An org with one endpoint and `n` events queued at `when`. */
  async function org(name: string, n: number, when: Date) {
    const id = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, id);
    await withOrg(app, id, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        id,
        `https://${name.toLowerCase()}.example/h`,
        ["com.levyrail.tax.determined"],
        user,
      ),
    );
    const events: string[] = [];
    await withOrg(app, id, async (tx) => {
      for (let i = 0; i < n; i++) {
        const e = uuidv7();
        events.push(e);
        await enqueueEvent(tx, id, { id: e, type: "com.levyrail.tax.determined" }, when);
      }
    });
    return { id, events };
  }

  it("an org with 60 earlier events and one with 1 later event: the first claim of 20 has both", async () => {
    const big = await org("Big", 60, t0);
    const small = await org("Small", 1, at(1));
    const claims = await claimDueDeliveriesAt(pgx.admin, 20, at(10_000));
    expect(claims).toHaveLength(20);
    expect(claims.filter((c) => c.orgId === small.id)).toHaveLength(1);
    expect(claims.filter((c) => c.orgId === big.id)).toHaveLength(19);
  });

  it("with one org only, the claim is its due order, up to its cap of 20", async () => {
    const id = await createOrg(pgx.admin, "Alone");
    const user = await createUser(pgx.admin, id);
    await withOrg(app, id, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        id,
        "https://alone.example/h",
        ["com.levyrail.tax.determined"],
        user,
      ),
    );
    // 30 events, each one millisecond after the one before.
    const events: string[] = [];
    await withOrg(app, id, async (tx) => {
      for (let i = 0; i < 30; i++) {
        const e = uuidv7();
        events.push(e);
        await enqueueEvent(tx, id, { id: e, type: "com.levyrail.tax.determined" }, at(i));
      }
    });
    const claims = await claimDueDeliveriesAt(pgx.admin, 25, at(10_000));
    const due = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from outbox_events where org_id = ${id}::uuid order by created_at limit 20`,
    );
    expect(events).toHaveLength(30);
    expect(claims.map((c) => c.outboxEventId)).toEqual(due.map((r) => r.id));
  });

  it("21 orgs with an earlier backlog and one with a later event: the later org is in the next claim", async () => {
    const big = [];
    for (let i = 0; i < 21; i++) big.push(await org(`Many${String(i)}`, 3, t0));
    const late = await org("Late", 1, at(1));
    const first = await claimDueDeliveriesAt(pgx.admin, 20, at(10_000));
    const second = await claimDueDeliveriesAt(pgx.admin, 20, at(10_001));
    const all = [...first, ...second];
    expect(all.filter((c) => c.orgId === late.id)).toHaveLength(1);
    // No org was served twice before every org with work was served once.
    const firstRound = new Set(all.slice(0, 22).map((c) => c.orgId));
    expect(firstRound.size).toBe(22);
    expect(big).toHaveLength(21);
  });

  it("the turn's lookup of an org's last claim is one probe of the partial index, with no sort (C14)", async () => {
    const a = await org("PlanA", 1, at(0));
    // The function's own subquery, as it is written in claim_due_deliveries_at.
    const body = await queryRows<{ src: string }>(
      pgx.admin,
      sql`select prosrc as src from pg_proc where proname = 'claim_due_deliveries_at'`,
    );
    const m = /\(SELECT f\.recorded_at FROM public\.outbox_deliveries f[\s\S]*?LIMIT 1\)/.exec(
      body[0]?.src ?? "",
    );
    expect(m).not.toBeNull();
    const probe = (m?.[0] ?? "").slice(1, -1).replace("l.org", `'${a.id}'::uuid`);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local enable_seqscan = off");
      await c.query("set local enable_bitmapscan = off");
      const r = await c.query<{ "QUERY PLAN": unknown }>(`explain (format json) ${probe}`);
      const plan = JSON.stringify(r.rows[0]?.["QUERY PLAN"]);
      expect(plan).toContain("outbox_deliveries_org_claimed_idx");
      expect(plan).not.toContain('"Node Type":"Sort"');
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});
