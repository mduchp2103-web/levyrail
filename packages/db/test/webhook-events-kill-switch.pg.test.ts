// ADR-028 §2.2 (amended 18/12), AC-E1, AC-E4 and AC-E5 on a real PostgreSQL: the outbox events of a
// kill switch change are written by the worker, from the `kill_switches` row, by
// `store_kill_switch_events(limit)`, in batches, and never by the setter. An org or key switch
// reaches its own org; a global switch reaches every org that listened when it was made, in
// ascending org id, one event each, with ids and bodies that never name another org.
import { randomBytes } from "node:crypto";
import { WebhookBody } from "@levyrail/contracts/api";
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
const SAME_URL = "https://receiver.example/hook";
const TYPE = "kill_switch.changed";

describePg("the worker writes the kill switch webhook events (real Postgres, ADR-028 §2.2)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten: Record<string, Tenant> = {};
  const ep: Record<string, string> = {};
  let n = 0;

  const newOrg = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const t = await withOrg(app, org, (tx) => tenant(tx, name, 4, org));
    ten[name] = t;
    return t;
  };
  const endpoint = async (k: string, name: string, url: string, types: string[], active = true) => {
    const t = ten[k] as Tenant;
    const person = await createUser(pgx.admin, t.org);
    const e = await withOrg(app, t.org, (tx) =>
      registerWebhookEndpoint(tx, kek, t.org, url, types, person),
    );
    if (!active)
      await withOrg(app, t.org, (tx) => setWebhookEndpointActive(tx, e.id, person, false));
    ep[name] = e.id;
  };
  const setOrg = (k: string, state: string, key: string | null = null) =>
    withOrg(app, (ten[k] as Tenant).org, async (tx) => {
      const res: unknown = await tx.execute(
        sql`select id from set_kill_switch(${key === null ? "org" : "api_key"}, ${key}::uuid, ${state}, ${(ten[k] as Tenant).user}::uuid, 'test')`,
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
  /** One call of the worker's function, as the worker role. */
  const call = async (limit: number) =>
    (
      await queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select store_kill_switch_events(${limit}::integer) as r`,
      )
    )[0]?.r;
  /** The worker's loop: calls until the function finds nothing to do. */
  const drain = async (limit = 100) => {
    let calls = 0;
    while ((await call(limit)) === true) calls++;
    return calls;
  };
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
  const progress = async (switchId: string) =>
    (
      await queryRows<{ last_org: string | null; done: boolean }>(
        pgx.admin,
        sql`select last_org::text, done from kill_switch_events_progress where switch_id = ${switchId}::uuid`,
      )
    )[0];
  const at = async (id: string) =>
    (
      await queryRows<{ at: string }>(
        pgx.admin,
        sql`select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
              from kill_switches where id = ${id}::uuid`,
      )
    )[0]?.at ?? "";
  const body = (id: string, org: string, scope: string, state: string, when: string) => ({
    schema: "levyrail.webhook.v1",
    id: `kill_switch:${id}:${org}`,
    type: TYPE,
    occurred_at: when,
    kill_switch_id: id,
    scope,
    state,
  });
  /** An org with exactly one person, as erase_account wants, one listening endpoint and a setter. */
  const soloOrg = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const user = await createUser(pgx.admin, org);
    const [p] = await queryRows<{ person_id: string }>(
      pgx.admin,
      sql`select person_id::text from users where id = ${user}::uuid`,
    );
    await withOrg(app, org, (tx) =>
      registerWebhookEndpoint(
        tx,
        kek,
        org,
        `https://${name.toLowerCase()}.example/h`,
        [TYPE],
        user,
      ),
    );
    const set = (state: string) =>
      withOrg(app, org, async (tx) => {
        const res: unknown = await tx.execute(
          sql`select id from set_kill_switch('org', null::uuid, ${state}, ${user}::uuid, 'test')`,
        );
        return (res as { rows: { id: string }[] }).rows[0]?.id ?? "";
      });
    const erase = async () => {
      await pgx.adminPool.query(
        "select lock_account($1::uuid, 'operator one', 'erasure request')",
        [org],
      );
      await pgx.adminPool.query(
        "select * from erase_account($1::uuid, 'operator one', 'request #1', false)",
        [p?.person_id],
      );
    };
    const unlock = () =>
      pgx.adminPool.query("select * from unlock_account($1::uuid, 'operator one', 'back')", [org]);
    return { org, set, erase, person: p?.person_id ?? "", unlock };
  };
  const outboxCount = async () =>
    Number(
      (await queryRows<{ c: string }>(pgx.admin, sql`select count(*) as c from outbox_events`))[0]
        ?.c,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C", "D"]) await newOrg(k);
    // Same receiver URL for A and B (AC-E4). A also has a switched-off endpoint, one for other
    // types and a legacy "*"; C lists another type; D has no endpoint.
    await endpoint("A", "a", SAME_URL, [TYPE, "action.authorization"]);
    await endpoint("A", "a-off", "https://off.example/h", [TYPE], false);
    await endpoint("A", "a-other", "https://other.example/h", ["action.execution"]);
    await endpoint("A", "a-star", "https://star.example/h", ["*"]);
    await endpoint("B", "b", SAME_URL, [TYPE]);
    await endpoint("C", "c", "https://c.example/h", ["action.authorization"]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("AC-E5: the setter writes no outbox row, and the worker writes the org's event afterwards, from the row", async () => {
    const before = await outboxCount();
    const orgOn = await setOrg("A", "on");
    expect(await outboxCount()).toBe(before);
    expect(await stored(orgOn)).toEqual([]);
    expect(await progress(orgOn)).toBeUndefined();
    await drain();
    expect(await stored(orgOn)).toEqual([
      {
        org_id: ten.A?.org,
        event: body(orgOn, ten.A?.org ?? "", "org", "on", await at(orgOn)),
        endpoints: [ep["a"]],
      },
    ]);
    expect(await progress(orgOn)).toEqual({ last_org: ten.A?.org, done: true });
    // An org that lists another type, and one with no endpoint, stored nothing for their switch.
    const c = await setOrg("C", "on");
    const d = await setOrg("D", "on");
    await drain();
    expect(await stored(c)).toEqual([]);
    expect(await stored(d)).toEqual([]);
    expect(await progress(d)).toEqual({ last_org: null, done: true });
    await setOrg("A", "off");
    await setOrg("C", "off");
    await setOrg("D", "off");
    await drain();
  });

  it("AC-E1 and AC-E4: a global switch gives one event to each org with a listening endpoint, with distinct ids, and the body parses with the contract", async () => {
    const on = await setGlobal("on");
    await drain();
    const got = await stored(on);
    const [a, b] = [ten.A?.org ?? "", ten.B?.org ?? ""].sort();
    expect(got.map((g) => g.org_id)).toEqual([a, b]);
    for (const g of got) {
      expect(g.event).toEqual(body(on, g.org_id, "global", "on", await at(on)));
      expect(WebhookBody.safeParse(g.event).success).toBe(true);
    }
    expect(got.find((g) => g.org_id === ten.A?.org)?.endpoints).toEqual([ep["a"]]);
    expect(got.find((g) => g.org_id === ten.B?.org)?.endpoints).toEqual([ep["b"]]);
    // Same receiver URL, two distinct webhook ids, and no body holds the other org's id.
    expect(new Set(got.map((g) => g.event["id"])).size).toBe(2);
    for (const g of got) {
      const other = g.org_id === ten.A?.org ? ten.B?.org : ten.A?.org;
      expect(JSON.stringify(g.event)).not.toContain(other ?? "?");
    }
    // Off is a second change with its own row and its own events; a repeat call stores nothing.
    const off = await setGlobal("off");
    await drain();
    expect((await stored(off)).map((g) => g.event["state"])).toEqual(["off", "off"]);
    expect(await call(100)).toBe(false);
    expect((await stored(on)).length).toBe(2);
  });

  it("AC-E5: batches resume at the next org, a crashed call writes nothing and is redone, and each org's event is stored once, in ascending org id", async () => {
    for (const k of ["E1", "E2", "E3"]) {
      await newOrg(k);
      await endpoint(k, `e-${k}`, `https://${k.toLowerCase()}.example/h`, [TYPE]);
    }
    const listening = [ten.A, ten.B, ten.E1, ten.E2, ten.E3].map((t) => t?.org ?? "").sort();
    const id = await setGlobal("on");
    // The first call stores the lowest org id's event and moves the cursor to it.
    expect(await call(1)).toBe(true);
    expect((await stored(id)).map((g) => g.org_id)).toEqual([listening[0]]);
    expect(await progress(id)).toEqual({ last_org: listening[0], done: false });
    // A call that fails after writing its batch rolls everything back, cursor included.
    await expect(
      pgx.worker.transaction(async (tx) => {
        await tx.execute(sql`select store_kill_switch_events(2::integer)`);
        throw new Error("the worker dies here");
      }),
    ).rejects.toThrow(/dies here/);
    expect((await stored(id)).map((g) => g.org_id)).toEqual([listening[0]]);
    expect(await progress(id)).toEqual({ last_org: listening[0], done: false });
    // The next call redoes that batch: orgs 2 and 3, no repeat, no gap.
    expect(await call(2)).toBe(true);
    expect((await stored(id)).map((g) => g.org_id)).toEqual(listening.slice(0, 3));
    expect(await progress(id)).toEqual({ last_org: listening[2], done: false });
    // A batch that is not full closes the switch; nothing is left to do afterwards.
    expect(await call(5)).toBe(true);
    expect((await stored(id)).map((g) => g.org_id)).toEqual(listening);
    expect(await progress(id)).toEqual({ last_org: listening[4], done: true });
    expect(await call(5)).toBe(false);
    expect((await stored(id)).length).toBe(5);
    await setGlobal("off");
    await drain();
  });

  it("AC-E5: two workers draining one switch never write an org's event twice, and miss none", async () => {
    const id = await setGlobal("on");
    await Promise.all([drain(2), drain(2), drain(1)]);
    const got = await stored(id);
    expect(got.length).toBe(5);
    expect(new Set(got.map((g) => g.org_id)).size).toBe(5);
    await setGlobal("off");
    await Promise.all([drain(2), drain(1)]);
  });

  it("an org made after the change, an endpoint made after it, and an endpoint switched off since get nothing (§2.2: an endpoint made later never receives earlier events)", async () => {
    await newOrg("F");
    await endpoint("F", "f-before", "https://f-before.example/h", [TYPE]);
    await endpoint("F", "f-off-later", "https://f-off.example/h", [TYPE]);
    const id = await setGlobal("on");
    await newOrg("G");
    await endpoint("G", "g-after", "https://g.example/h", [TYPE]);
    await endpoint("F", "f-after", "https://f-after.example/h", [TYPE]);
    const person = await createUser(pgx.admin, ten.F?.org ?? "");
    await withOrg(app, ten.F?.org ?? "", (tx) =>
      setWebhookEndpointActive(tx, ep["f-off-later"] ?? "", person, false),
    );
    await drain();
    const got = await stored(id);
    expect(got.map((g) => g.org_id)).toContain(ten.F?.org);
    expect(got.map((g) => g.org_id)).not.toContain(ten.G?.org);
    // F's one event goes to the endpoint that existed and is active: not the later one, not the
    // one switched off.
    expect(got.find((g) => g.org_id === ten.F?.org)?.endpoints).toEqual([ep["f-before"]]);
    await setGlobal("off");
    await drain();
  });

  it("a switch of a sandbox key reaches nobody; one of a real key reaches its org (ADR-014)", async () => {
    const [sk] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.A?.org ?? "",
        prefix: "lr_test_kwsbx00a",
        secretHash: hex("kwsbx"),
        scopes: ["actions:write"],
        agentId: ten.A?.agent ?? "",
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [rk] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.A?.org ?? "",
        prefix: "lr_test_kwreal0a",
        secretHash: hex("kwreal"),
        scopes: ["actions:write"],
        agentId: ten.A?.agent ?? "",
      })
      .returning({ id: apiKeys.id });
    const sandboxOn = await setOrg("A", "on", sk?.id ?? "");
    const realOn = await setOrg("A", "on", rk?.id ?? "");
    await drain();
    expect(await stored(sandboxOn)).toEqual([]);
    expect(await progress(sandboxOn)).toEqual({ last_org: null, done: true });
    expect((await stored(realOn)).map((g) => [g.org_id, g.event["scope"]])).toEqual([
      [ten.A?.org, "api_key"],
    ]);
    await setOrg("A", "off", sk?.id ?? "");
    await setOrg("A", "off", rk?.id ?? "");
    await drain();
  });

  it("an org erased since the change gets nothing: erase_account switches its endpoints off", async () => {
    const x = await soloOrg("X");
    const id = await x.set("on");
    await x.erase();
    await drain();
    expect(await stored(id)).toEqual([]);
    const all = await setGlobal("on");
    await drain();
    expect((await stored(all)).map((g) => g.org_id)).not.toContain(x.org);
    await setGlobal("off");
    await drain();
  });

  it("the setters and erase_account of one org, run together, never deadlock (the order of ADR-010 §2.8)", async () => {
    for (let i = 0; i < 6; i++) {
      const r = await soloOrg(`R${String(++n)}`);
      await pgx.adminPool.query(
        "select lock_account($1::uuid, 'operator one', 'erasure request')",
        [r.org],
      );
      const results = await Promise.allSettled([r.erase(), r.set("on"), call(100), call(100)]);
      expect(results[0].status).toBe("fulfilled");
      // The worker neither deadlocks nor fails, whatever the erasure and the setter do.
      expect(results[2].status).toBe("fulfilled");
      expect(results[3].status).toBe("fulfilled");
      for (const x of results) {
        if (x.status === "rejected")
          expect(String((x.reason as { code?: string }).code ?? x.reason)).not.toBe("40P01");
      }
    }
    await drain();
  });

  it("an org whose erasure is under way: the pass comes first, the worker waits for it and stores nothing (AC-E5)", async () => {
    const x = await soloOrg(`W${String(++n)}`);
    const id = await x.set("on");
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      x.org,
    ]);
    const c = await pgx.adminPool.connect();
    let finished = false;
    let run: Promise<boolean | undefined> | undefined;
    try {
      await c.query("begin");
      await c.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [
        x.person,
      ]);
      run = call(100).then((r) => {
        finished = true;
        return r;
      });
      // The call is held at the org's erasure pass while the erasure is open.
      await new Promise((r) => setTimeout(r, 700));
      expect(finished).toBe(false);
      await c.query("commit");
    } finally {
      c.release();
    }
    await run;
    await drain();
    expect(await stored(id)).toEqual([]);
    const [d] = await queryRows<{ c: string }>(
      pgx.admin,
      sql`select count(*) as c from outbox_deliveries where org_id = ${x.org}::uuid`,
    );
    expect(Number(d?.c)).toBe(0);
  });

  it("a second worker skips a switch whose batch another worker holds open, and never waits for it (the row lock of §2.2)", async () => {
    const id = await setGlobal("on");
    // The first batch is committed, so the progress row exists and the switch is not done.
    expect(await call(1)).toBe(true);
    expect((await progress(id))?.done).toBe(false);
    const idle = new Promise<string>((r) => {
      setTimeout(() => {
        r("waited");
      }, 4000);
    });
    const second = await pgx.worker.transaction(async (tx) => {
      // This batch is open: it holds the switch's progress row.
      await tx.execute(sql`select store_kill_switch_events(1::integer)`);
      return Promise.race([call(100).then((r) => `answered ${String(r)}`), idle]);
    });
    expect(second).toBe("answered false");
    await drain();
    const got = await stored(id);
    expect(new Set(got.map((g) => g.org_id)).size).toBe(got.length);
    await setGlobal("off");
    await drain();
  });

  it("the unlock that restores a switch gives its off and on distinct, ordered times (unlock_account writes both in one transaction)", async () => {
    const y = await soloOrg(`U${String(++n)}`);
    await y.set("on");
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'hold')", [y.org]);
    await y.unlock();
    await drain();
    const rows = await queryRows<{ state: string; at: string }>(
      pgx.admin,
      sql`select event ->> 'state' as state, event ->> 'occurred_at' as at from outbox_events
           where org_id = ${y.org}::uuid and event ->> 'type' = ${TYPE}
           order by event ->> 'occurred_at'`,
    );
    // on (the person), on (the lock), then the unlock: off, and on again for the person.
    expect(rows.map((r) => r.state)).toEqual(["on", "on", "off", "on"]);
    const times = rows.map((r) => r.at);
    expect(new Set(times).size).toBe(4);
    expect([...times].sort()).toEqual(times);
  });

  it("only the worker role can run the function, the limit is 1 to 100 (a larger one is refused, not clamped), and no runtime role touches the progress table", async () => {
    const roles = await queryRows<{ role: string; run: boolean; read: boolean; write: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'store_kill_switch_events(integer)', 'EXECUTE') as run,
                 has_table_privilege(r.oid, 'public.kill_switch_events_progress', 'SELECT') as read,
                 has_table_privilege(r.oid, 'public.kill_switch_events_progress', 'INSERT, UPDATE, DELETE') as write
            from pg_roles r where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_worker')
           order by 1`,
    );
    expect(roles).toEqual([
      { role: "levyrail_app", run: false, read: false, write: false },
      { role: "levyrail_auth", run: false, read: false, write: false },
      { role: "levyrail_worker", run: true, read: false, write: false },
    ]);
    const [pub] = await queryRows<{ c: number }>(
      pgx.admin,
      sql`select count(*)::int as c from pg_proc p, aclexplode(p.proacl) a
           where p.oid = 'store_kill_switch_events(integer)'::regprocedure and a.grantee = 0`,
    );
    expect(pub?.c).toBe(0);
    const [rls] = await queryRows<{ rls: boolean; policies: number }>(
      pgx.admin,
      sql`select c.relrowsecurity as rls,
                 (select count(*)::int from pg_policy where polrelid = c.oid) as policies
            from pg_class c where c.oid = 'public.kill_switch_events_progress'::regclass`,
    );
    expect(rls).toEqual({ rls: true, policies: 0 });
    // drizzle wraps the database error: the text of the cause is the database's.
    const why = async (run: Promise<unknown>) => {
      try {
        await run;
      } catch (e) {
        return String((e as { cause?: { message?: string } }).cause?.message ?? e);
      }
      return "no error";
    };
    for (const bad of [0, 101, -1]) expect(await why(call(bad))).toMatch(/limit is 1 to 100/);
    expect(
      await why(pgx.worker.execute(sql`select store_kill_switch_events(null::integer)`)),
    ).toMatch(/limit is 1 to 100/);
    expect(await why(pgx.app.execute(sql`select store_kill_switch_events(10::integer)`))).toMatch(
      /permission denied/,
    );
  });

  it("the function takes no kill switch lock row: no kill_switch_locks or kill_switch_gates reference in its source", async () => {
    const [f] = await queryRows<{ src: string }>(
      pgx.admin,
      sql`select prosrc as src from pg_proc where oid = 'store_kill_switch_events(integer)'::regprocedure`,
    );
    expect(f?.src).not.toMatch(/kill_switch_locks|kill_switch_gates/);
    expect(f?.src).toMatch(/FOR UPDATE OF q SKIP LOCKED/);
  });
});
