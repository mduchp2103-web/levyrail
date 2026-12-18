// REAL POSTGRES: the worker's pass writes the kill switch events as the runtime role (ADR-028 §2.2,
// amended 18/12, AC-E1, AC-E4). Three orgs: A and B listen for `kill_switch.changed`, C has an
// endpoint for another type. A global switch gives A and B one event each and C none, and the
// pass answers with the calls that worked; a second pass writes nothing.
import { randomBytes } from "node:crypto";
import { WebhookBody } from "@levyrail/contracts/api";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  kekFromBytes,
  registerWebhookEndpoint,
  withOrg,
} from "../../../packages/db/src/index.js";
import { type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg, createUser } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { storeKillSwitchEvents } from "../src/index.js";

const kek = kekFromBytes(randomBytes(32));

describePg("the worker pass writes the kill switch events (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten: Record<string, Tenant> = {};

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const [name, types] of [
      ["A", ["kill_switch.changed"]],
      ["B", ["kill_switch.changed", "action.verification"]],
      ["C", ["action.verification"]],
    ] as const) {
      const org = await createOrg(pgx.admin, name);
      const t = await withOrg(app, org, (tx) => tenant(tx, name, 2, org));
      ten[name] = t;
      const person = await createUser(pgx.admin, org);
      await withOrg(app, org, (tx) =>
        registerWebhookEndpoint(tx, kek, org, `https://${name}.example/hook`, [...types], person),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a global change: one event per listening org, none for the other, and a second pass writes nothing", async () => {
    const [made] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from set_global_kill_switch('on', 'ops:test', 'drill')`,
    );
    const id = made?.id ?? "";
    // The setter wrote no outbox row (AC-E5): the pass does.
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from outbox_events where event ->> 'kill_switch_id' = ${id}`,
      ),
    ).toEqual([]);
    const first = await storeKillSwitchEvents(pgx.worker);
    expect(first.calls).toBeGreaterThanOrEqual(1);
    const rows = await queryRows<{ org_id: string; event: Record<string, unknown>; n: string }>(
      pgx.admin,
      sql`select e.org_id::text, e.event, (select count(*) from outbox_deliveries d where d.outbox_event_id = e.id) as n
            from outbox_events e where e.event ->> 'kill_switch_id' = ${id} order by e.org_id`,
    );
    const a = (ten.A as Tenant).org;
    const b = (ten.B as Tenant).org;
    expect(rows.map((r) => r.org_id).sort()).toEqual([a, b].sort());
    for (const r of rows) {
      expect(Number(r.n)).toBe(1);
      expect(r.event.id).toBe(`kill_switch:${id}:${r.org_id}`);
      expect(WebhookBody.safeParse(r.event).success).toBe(true);
      // Never another org's id in an org's event.
      const other = r.org_id === a ? b : a;
      expect(JSON.stringify(r.event)).not.toContain(other);
      expect(JSON.stringify(r.event)).not.toContain((ten.C as Tenant).org);
    }
    expect(await storeKillSwitchEvents(pgx.worker)).toEqual({ calls: 0 });
    expect(
      Number(
        (
          await queryRows<{ n: string }>(
            pgx.admin,
            sql`select count(*) as n from outbox_events where event ->> 'kill_switch_id' = ${id}`,
          )
        )[0]?.n,
      ),
    ).toBe(2);
  });

  it("the app role cannot run the function: only the worker's pass writes these events", async () => {
    const err: unknown = await app
      .execute(sql`select store_kill_switch_events(100::integer)`)
      .then(() => null)
      .catch((e: unknown) => e);
    // 42501: insufficient_privilege (not "function does not exist", not a connection error).
    expect((err as { cause?: { code?: string } } | null)?.cause?.code).toBe("42501");
  });
});
