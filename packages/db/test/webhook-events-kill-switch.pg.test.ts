// ADR-028 §2.2, AC-E1 and AC-E4 on a real PostgreSQL: a kill switch change stores its outbox event
// in the transaction that writes the row. An org or key switch reaches its own org; a global
// switch reaches every org with a listening endpoint, as one event each, with ids and bodies that
// never name another org.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  apiKeys,
  kekFromBytes,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  withOrg,
} from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const kek = kekFromBytes(randomBytes(32));
type K = "A" | "B" | "C" | "D";
const SAME_URL = "https://receiver.example/hook";

describePg("the kill switch stores its webhook event (real Postgres, ADR-028 §2.2)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const ep: Record<string, string> = {};
  let keyA = "";

  const endpoint = async (k: K, name: string, url: string, types: string[], active = true) => {
    const t = ten[k];
    const person = await createUser(pgx.admin, t.org);
    const e = await withOrg(app, t.org, (tx) =>
      registerWebhookEndpoint(tx, kek, t.org, url, types, person),
    );
    if (!active)
      await withOrg(app, t.org, (tx) => setWebhookEndpointActive(tx, e.id, person, false));
    ep[name] = e.id;
  };
  const setOrg = (k: K, state: string, key: string | null = null) =>
    withOrg(app, ten[k].org, async (tx) => {
      const res: unknown = await tx.execute(
        sql`select id from set_kill_switch(${key === null ? "org" : "api_key"}, ${key}::uuid, ${state}, ${ten[k].user}::uuid, 'test')`,
      );
      return (res as { rows: { id: string }[] }).rows[0]?.id ?? "";
    });
  const setGlobal = async (state: string) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from set_global_kill_switch(${state}, 'ops:test', 'test')`,
      )
    )[0]?.id ?? "";
  /** The stored events of one switch row, with the org and the deliveries of each. */
  const stored = (switchId: string) =>
    queryRows<{ org_id: string; event: Record<string, unknown>; endpoints: string[] }>(
      pgx.admin,
      sql`select e.org_id::text, e.event,
                 coalesce(array_agg(d.endpoint_id::text order by d.endpoint_id) filter (where d.id is not null), '{}') as endpoints
            from outbox_events e left join outbox_deliveries d on d.outbox_event_id = e.id
           where e.event ->> 'kill_switch_id' = ${switchId}
           group by e.id order by e.org_id`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
    }
    const [row] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.A.org,
        prefix: "lr_test_kwh0000a",
        secretHash: hex("kwh"),
        scopes: ["actions:write"],
        agentId: ten.A.agent,
      })
      .returning({ id: apiKeys.id });
    keyA = row?.id ?? "";
    // A and B have the same receiver URL (AC-E4); A also has an endpoint that is switched off,
    // one for other types and a legacy "*"; C lists another type; D has no endpoint.
    await endpoint("A", "a", SAME_URL, ["kill_switch.changed", "action.authorization"]);
    await endpoint("A", "a-off", "https://off.example/h", ["kill_switch.changed"], false);
    await endpoint("A", "a-other", "https://other.example/h", ["action.execution"]);
    await endpoint("A", "a-star", "https://star.example/h", ["*"]);
    await endpoint("B", "b", SAME_URL, ["kill_switch.changed"]);
    await endpoint("C", "c", "https://c.example/h", ["action.authorization"]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const body = (id: string, org: string, scope: string, state: string, at: string) => ({
    schema: "levyrail.webhook.v1",
    id: `kill_switch:${id}:${org}`,
    type: "kill_switch.changed",
    occurred_at: at,
    kill_switch_id: id,
    scope,
    state,
  });
  const at = async (id: string) =>
    (
      await queryRows<{ at: string }>(
        pgx.admin,
        sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
              from kill_switches where id = ${id}::uuid`,
      )
    )[0]?.at ?? "";

  it("AC-E1: an org switch and a key switch reach their own org's active endpoint that lists the type, and no other org", async () => {
    const orgOn = await setOrg("A", "on");
    expect(await stored(orgOn)).toEqual([
      {
        org_id: ten.A.org,
        event: body(orgOn, ten.A.org, "org", "on", await at(orgOn)),
        endpoints: [ep["a"]],
      },
    ]);
    const keyOn = await setOrg("A", "on", keyA);
    expect(await stored(keyOn)).toEqual([
      {
        org_id: ten.A.org,
        event: body(keyOn, ten.A.org, "api_key", "on", await at(keyOn)),
        endpoints: [ep["a"]],
      },
    ]);
    // An org that lists another type, and one with no endpoint, stored nothing for their own switch.
    expect(await stored(await setOrg("C", "on"))).toEqual([]);
    expect(await stored(await setOrg("D", "on"))).toEqual([]);
    await setOrg("A", "off", keyA);
    await setOrg("A", "off");
  });

  it("AC-E1 and AC-E4: a global switch gives one event to each org with a listening endpoint, with distinct ids", async () => {
    const on = await setGlobal("on");
    const got = await stored(on);
    const [a, b] = [ten.A.org, ten.B.org].sort();
    expect(got.map((g) => g.org_id)).toEqual([a, b]);
    for (const g of got) expect(g.event).toEqual(body(on, g.org_id, "global", "on", await at(on)));
    expect(got.find((g) => g.org_id === ten.A.org)?.endpoints).toEqual([ep["a"]]);
    expect(got.find((g) => g.org_id === ten.B.org)?.endpoints).toEqual([ep["b"]]);
    // Same receiver URL, two distinct webhook ids, and no body holds the other org's id.
    const ids = got.map((g) => g.event["id"]);
    expect(new Set(ids).size).toBe(2);
    for (const g of got) {
      const other = g.org_id === ten.A.org ? ten.B.org : ten.A.org;
      expect(JSON.stringify(g.event)).not.toContain(other);
    }
    // Off is a second change with its own row and its own events.
    const off = await setGlobal("off");
    expect(off).not.toBe(on);
    expect((await stored(off)).map((g) => g.event["state"])).toEqual(["off", "off"]);
  });

  it("a switch that is rolled back stores no event", async () => {
    let id = "";
    await expect(
      withOrg(app, ten.A.org, async (tx) => {
        const res: unknown = await tx.execute(
          sql`select id from set_kill_switch('org', null::uuid, 'on', ${ten.A.user}::uuid, 'test')`,
        );
        id = (res as { rows: { id: string }[] }).rows[0]?.id ?? "";
        throw new Error("roll back");
      }),
    ).rejects.toThrow();
    expect(id).not.toBe("");
    expect(await stored(id)).toEqual([]);
  });

  it("the trigger exists on kill_switches, is enabled and calls the one function", async () => {
    expect(
      await queryRows(
        pgx.admin,
        sql`select c.relname as tbl, t.tgname as name, t.tgenabled as enabled, p.proname as fn
              from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
             where p.proname = 'webhook_event_from_kill_switch' and not t.tgisinternal`,
      ),
    ).toEqual([
      {
        tbl: "kill_switches",
        name: "kill_switches_webhook",
        enabled: "O",
        fn: "webhook_event_from_kill_switch",
      },
    ]);
  });
});
