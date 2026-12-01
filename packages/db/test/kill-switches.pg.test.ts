// REAL POSTGRES: migration 0037 (LEV-012 slice S3a; ADR-008 §2.5; docs/lev-012/spec.md §5.2
// cases 1–4 and 9, and the privilege part of 6a). Two tenants without a parent (A, B), two
// sites, plus an agency with one client (C). Dispatch (cases 5–8) comes with S3b and S3c.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, actions, apiKeys, users, withOrg } from "../src/index.js";
import { T0, type Tenant, failure, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

interface Row {
  id: string | null;
  seq: string | null;
  scope: string | null;
  org_id: string | null;
  api_key_id: string | null;
  state: string | null;
  actor_kind: string | null;
  actor_user_id: string | null;
  actor_label: string | null;
  reason: string | null;
}
type K = "A" | "B" | "C";

describePg("kill switches (0037, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const keys = {} as Record<"A1" | "A2" | "B1" | "C1", string>;
  let agency: string;
  let agencyUser: string;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
    }
    agency = await createOrg(pgx.admin, "Agency", "platform");
    const client = await createOrg(pgx.admin, "C", "seller", agency);
    ten.C = await withOrg(app, client, (tx) => tenant(tx, "C", 2, client));
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: agency, displayName: "Agency approver" })
      .returning({ id: users.id });
    agencyUser = u?.id ?? "";
    for (const name of ["A1", "A2", "B1", "C1"] as const) {
      const t = ten[name.charAt(0) as K];
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_ks0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning({ id: apiKeys.id });
      keys[name] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const one = async (db: Db, q: SQL): Promise<Row> => {
    const [row] = await queryRows<Row>(db, q);
    if (row === undefined) throw new Error("no row");
    return row;
  };
  /** `set_kill_switch` in a session of tenant `k` (the org is never an argument). */
  const set = (
    k: K,
    state: string,
    o: { scope?: string; key?: string | null; user?: string; reason?: string | null } = {},
  ) =>
    withOrg(app, ten[k].org, (tx) =>
      one(
        tx,
        sql`select * from set_kill_switch(${o.scope ?? (o.key ? "api_key" : "org")}, ${o.key ?? null}::uuid,
              ${state}, ${o.user ?? ten[k].user}::uuid, ${o.reason === undefined ? "incident" : o.reason})`,
      ),
    );
  const setGlobal = (state: string, label: string | null = "ops:on-call", reason = "incident") =>
    one(pgx.admin, sql`select * from set_global_kill_switch(${state}, ${label}, ${reason})`);
  /** `kill_switch_covers` asked from a session of tenant `k`. */
  const covers = async (k: K, org: string, key: string | null = null) =>
    (
      await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ s: string | null }>(
          tx,
          sql`select kill_switch_covers(${org}::uuid, ${key}::uuid) as s`,
        ),
      )
    )[0]?.s ?? null;
  const rowsOf = (db: Db, where: SQL) =>
    queryRows<Row>(db, sql`select * from kill_switches where ${where} order by seq`);
  /** What a tenant session may read: every column but `seq` (its gaps would count other orgs' changes). */
  const tenantRows = (db: Db, where: SQL) =>
    queryRows<Row>(
      db,
      sql`select id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason
          from kill_switches where ${where} order by occurred_at, id`,
    );

  it("1. audit: every change is one row in seq order; a repeat writes nothing; rows never change", async () => {
    const off0 = await set("C", "off");
    expect(off0.id).toBeNull(); // never switched: already off, nothing written
    const on1 = await set("C", "on", { reason: "leaked key" });
    await set("C", "off", { reason: "rotated" });
    const on2 = await set("C", "on", { reason: "again" });
    const again = await set("C", "on", { reason: "repeat" });
    expect(again.id).toBe(on2.id);
    const rows = await rowsOf(pgx.admin, sql`org_id = ${ten.C.org}`);
    expect(rows.map((r) => [r.scope, r.state, r.actor_kind, r.actor_user_id, r.reason])).toEqual([
      ["org", "on", "user", ten.C.user, "leaked key"],
      ["org", "off", "user", ten.C.user, "rotated"],
      ["org", "on", "user", ten.C.user, "again"],
    ]);
    expect(BigInt(rows[0]?.seq ?? 0) < BigInt(rows[2]?.seq ?? 0)).toBe(true);
    expect(rows[0]?.id).toBe(on1.id);
    // The agency reads its client's rows; it writes none (case 3).
    expect(
      await withOrg(app, agency, (tx) => tenantRows(tx, sql`org_id = ${ten.C.org}`)),
    ).toHaveLength(3);

    // A reason is a short note: not blank (no-break and zero-width spaces count as blank),
    // at most 500 characters, and never an API key, which an append-only row would keep
    // forever (issue #298). Checked even when the call changes nothing ("on" while on).
    const secret = `lr_live_ab12cd34_${"x".repeat(43)}`;
    for (const reason of [
      "",
      "  \n\t ",
      "\u00a0\u200b\ufeff",
      "\u3000\u2003\u200c\u2060",
      "\u000b\u000c\u00ad\u3164",
      secret.toUpperCase(),
      secret.replace("ab12cd34_", "ab12cd34 _"),
      secret.replace("_xxx", "_x\u200bxx"),
      `secret part only: ${"aB3_-".repeat(9)}`,
      null,
      "r".repeat(501),
      `leaked ${secret}`,
    ])
      for (const state of ["off", "on"])
        await expectDbError(set("C", state, { reason }), /kill switch: a reason is required/);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into kill_switches (id, scope, org_id, state, actor_kind, actor_user_id, reason)
            values (gen_random_uuid(), 'org', ${ten.C.org}::uuid, 'off', 'user', ${ten.C.user}::uuid, ${secret})`,
      ),
      /kill_switches_reason_note/,
    );
    for (const q of [
      sql`update kill_switches set reason = 'x' where id = ${on1.id}::uuid`,
      sql`delete from kill_switches where id = ${on1.id}::uuid`,
      sql`truncate kill_switches`,
      sql`update kill_switch_locks set scope_key = 'org:x'`,
      sql`delete from kill_switch_locks`,
      sql`truncate kill_switch_locks`,
    ])
      await expectDbError(pgx.admin.execute(q), /append-only/); // the owner too
    expect(await rowsOf(pgx.admin, sql`org_id = ${ten.C.org}`)).toHaveLength(3);
    // Concurrent setters of one switch queue on its lock row: one change, one row.
    for (const state of ["off", "on"])
      await Promise.all(Array.from({ length: 8 }, () => set("C", state, { reason: "race" })));
    expect((await rowsOf(pgx.admin, sql`org_id = ${ten.C.org}`)).map((r) => r.state)).toEqual([
      "on",
      "off",
      "on",
      "off",
      "on",
    ]);
    // A setter decides on the latest committed state: an older snapshot is refused.
    await expectDbError(
      app.transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${ten.C.org}, true)`);
          await tx.execute(
            sql`select set_kill_switch('org', null, 'off', ${ten.C.user}::uuid, 'r')`,
          );
        },
        { isolationLevel: "repeatable read" },
      ),
      /READ COMMITTED/,
    );
  });

  it("2. shape: every forbidden combination of scope, org, key and actor is refused", async () => {
    const A = ten.A;
    interface Shape {
      scope: string;
      org: string | null;
      key: string | null;
      state: string;
      kind: string;
      user: string | null;
      label: string | null;
      reason: string;
    }
    const ins = (r: Shape) =>
      pgx.admin.execute(
        sql`insert into kill_switches (id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason)
            values (gen_random_uuid(), ${r.scope}, ${r.org}::uuid, ${r.key}::uuid, ${r.state}, ${r.kind},
                    ${r.user}::uuid, ${r.label}, ${r.reason})`,
      );
    const org: Shape = {
      scope: "org",
      org: A.org,
      key: null,
      state: "off",
      kind: "user",
      user: A.user,
      label: null,
      reason: "r",
    };
    const key: Shape = { ...org, scope: "api_key", key: keys.A1 };
    const global: Shape = { ...org, scope: "global", org: null, kind: "operator", user: null };
    const glob: Shape = { ...global, label: "ops" };
    const bad: [string, Shape][] = [
      ["global with an org", { ...glob, org: A.org }],
      ["global with a key", { ...glob, key: keys.A1 }],
      ["global by a user", { ...glob, kind: "user", user: A.user, label: null }],
      ["org without an org", { ...org, org: null }],
      ["org with a key", { ...org, key: keys.A1 }],
      ["org by the operator", { ...org, kind: "operator", user: null, label: "ops" }],
      ["api_key without a key", { ...key, key: null }],
      ["api_key without an org", { ...key, org: null }],
      ["api_key by the operator", { ...key, kind: "operator", user: null, label: "ops" }],
      ["user with a label", { ...org, label: "ops" }],
      ["user without a user", { ...org, user: null }],
      ["operator without a label", global],
      ["operator with a blank label", { ...global, label: " \n" }],
      ["operator with a user", { ...glob, user: A.user }],
      ["unknown scope", { ...org, scope: "site" }],
      ["unknown state", { ...org, state: "paused" }],
      ["unknown actor kind", { ...org, kind: "agent" }],
      ["blank reason", { ...org, reason: " " }],
      ["a key of another org", { ...key, key: keys.B1 }],
      ["a user of another org", { ...org, user: ten.B.user }],
      ["an agency user for its client", { ...org, org: ten.C.org, user: agencyUser }],
    ];
    for (const [name, row] of bad)
      await expectDbError(ins(row), /kill_switches|cross-tenant reference/).catch((e: unknown) => {
        throw new Error(`accepted or wrong error: ${name}`, { cause: e });
      });
    expect(await rowsOf(pgx.admin, sql`org_id = ${A.org} or scope = 'global'`)).toHaveLength(0);
  });

  it("3. tenant: a switch is set, read and asked about only inside the session's own org", async () => {
    const { A, B, C } = ten;
    await expectDbError(set("A", "on", { key: keys.B1 }), /api key not found/);
    await expectDbError(set("A", "on", { user: B.user }), /not a user of the organization/);
    await expectDbError(set("C", "off", { user: agencyUser }), /not a user of the organization/);
    await expectDbError(
      withOrg(app, agency, (tx) =>
        tx.execute(sql`select set_kill_switch('org', null, 'on', ${C.user}::uuid, 'r')`),
      ),
      /not a user of the organization/,
    );
    await expectDbError(set("A", "on", { scope: "global" }), /scope is org/);
    await expectDbError(set("A", "on", { scope: "api_key", key: null }), /scope is org/);
    await expectDbError(set("A", "on", { scope: "org", key: keys.A1 }), /scope is org/);
    await expectDbError(set("A", "paused"), /state is on or off/);
    await expectDbError(
      app.execute(sql`select set_kill_switch('org', null, 'on', ${A.user}::uuid, 'r')`),
      /no organization/,
    );
    await expectDbError(covers("A", B.org), /not visible/);
    await expectDbError(covers("A", B.org, keys.B1), /not visible/);
    expect(await rowsOf(pgx.admin, sql`org_id in (${A.org}, ${B.org})`)).toHaveLength(0);

    // One key of A: A's other key, and B, stay uncovered.
    // Naming a key by its public prefix, or a ticket by its id, is a reason like any other.
    await set("A", "on", {
      key: keys.A1,
      reason: `lr_test_ks0000a1 leaked, ticket ${crypto.randomUUID()}; xoay khoá`,
    });
    expect(await covers("A", A.org, keys.A1)).toBe("api_key");
    expect(await covers("A", A.org, keys.A2)).toBeNull();
    expect(await covers("A", A.org)).toBeNull();
    expect(await covers("B", B.org, keys.B1)).toBeNull();
    // A's key named together with B's org is not covered either.
    expect(await covers("B", B.org, keys.A1)).toBeNull();
    // The whole org A: every key of A, still not B. The key's own switch is independent.
    await set("A", "on");
    expect(await covers("A", A.org, keys.A2)).toBe("org");
    expect(await covers("B", B.org, keys.B1)).toBeNull();
    await set("A", "off");
    expect(await covers("A", A.org, keys.A1)).toBe("api_key");
    expect(await covers("A", A.org, keys.A2)).toBeNull();

    expect(await withOrg(app, B.org, (tx) => tenantRows(tx, sql`true`))).toHaveLength(0);
    // Nor does the setter hand it back: its result has every column but seq, also on a call
    // that changes nothing (re-review of #434, F2).
    const back = await set("A", "on", { key: keys.A1, reason: "again" });
    expect(Object.keys(back).sort()).toEqual([
      "actor_kind",
      "actor_label",
      "actor_user_id",
      "api_key_id",
      "id",
      "occurred_at",
      "org_id",
      "reason",
      "scope",
      "state",
    ]);
    await expectDbError(
      withOrg(app, B.org, (tx) =>
        tx.execute(
          sql`select seq from set_kill_switch('org', null, 'off', ${B.user}::uuid, 'probe')`,
        ),
      ),
      /column "seq" does not exist/,
    );
    // seq is one counter for the whole table: no tenant reads it (review of #434, F2).
    for (const q of [
      sql`select seq from kill_switches`,
      sql`select * from kill_switches`,
      sql`select 1 from kill_switches order by seq`,
    ])
      await expectDbError(
        withOrg(app, B.org, (tx) => tx.execute(q)),
        /permission denied for table kill_switches/,
      );
    const seen = await withOrg(app, A.org, (tx) => tenantRows(tx, sql`true`));
    expect(seen.map((r) => [r.org_id, r.scope, r.state])).toEqual([
      [A.org, "api_key", "on"],
      [A.org, "org", "on"],
      [A.org, "org", "off"],
    ]);
    // Temporary tables of the same names, made by the runtime role, are not what the
    // functions read or write (issue #208).
    await withOrg(app, A.org, async (tx) => {
      await tx.execute(
        sql`create temp table kill_switches (id uuid, seq bigint, scope text, org_id uuid, api_key_id uuid, state text) on commit drop`,
      );
      await tx.execute(sql`create temp table kill_switch_locks (scope_key text) on commit drop`);
      const s = sql`select kill_switch_covers(${A.org}::uuid, ${keys.A1}::uuid) as s`;
      expect((await queryRows<{ s: string }>(tx, s))[0]?.s).toBe("api_key");
      await tx.execute(sql`select set_kill_switch('org', null, 'on', ${A.user}::uuid, 'temp')`);
      await tx.execute(sql`select set_kill_switch('org', null, 'off', ${A.user}::uuid, 'temp')`);
    });
    expect(await rowsOf(pgx.admin, sql`reason = 'temp'`)).toHaveLength(2);
    // The agency asks about its client; the client's switch (case 1) is on.
    expect(
      (
        await withOrg(app, agency, (tx) =>
          queryRows<{ s: string }>(tx, sql`select kill_switch_covers(${C.org}::uuid, null) as s`),
        )
      )[0]?.s,
    ).toBe("org");
  });

  it("4. global: only the operator sets it; a tenant learns the scope and nothing else", async () => {
    const { A, B } = ten;
    await expectDbError(
      app.execute(sql`select set_global_kill_switch('on', 'ops', 'r')`),
      /permission denied for function set_global_kill_switch/,
    );
    await expectDbError(
      withOrg(app, A.org, (tx) =>
        tx.execute(
          sql`insert into kill_switches (id, scope, org_id, state, actor_kind, actor_user_id, reason)
              values (gen_random_uuid(), 'org', ${A.org}::uuid, 'on', 'user', ${A.user}::uuid, 'r')`,
        ),
      ),
      /permission denied for table kill_switches/,
    );
    // Label and reason are checked before anything else, also on a call that changes nothing.
    for (const state of ["on", "off"]) {
      for (const label of [
        " ",
        "\u00a0",
        "\u3000\u200c",
        null,
        "l".repeat(201),
        `lr_test_ab12cd34_${"x".repeat(43)}`,
      ])
        await expectDbError(setGlobal(state, label), /kill switch: an operator label is required/);
      await expectDbError(setGlobal(state, "ops", " "), /kill switch: a reason is required/);
    }
    expect((await setGlobal("off")).id).toBeNull();
    try {
      const on = await setGlobal("on", "ops:on-call", "provider outage");
      expect((await setGlobal("on")).id).toBe(on.id);
      expect(await covers("B", B.org, keys.B1)).toBe("global");
      await set("A", "on"); // org, key and global all on: the widest scope answers
      expect(await covers("A", A.org, keys.A1)).toBe("global");
      await set("A", "off");
      expect(await covers("A", A.org, keys.A1)).toBe("global");
      for (const k of ["A", "B"] as const)
        expect(
          await withOrg(app, ten[k].org, (tx) => tenantRows(tx, sql`scope = 'global'`)),
        ).toHaveLength(0);
      expect(await tenantRows(app, sql`true`)).toHaveLength(0); // no org in the session: nothing
    } finally {
      await setGlobal("off", "ops:on-call", "recovered");
    }
    expect(await covers("B", B.org, keys.B1)).toBeNull();
    const rows = await rowsOf(pgx.admin, sql`scope = 'global'`);
    expect(rows.map((r) => [r.state, r.actor_kind, r.actor_label, r.reason])).toEqual([
      ["on", "operator", "ops:on-call", "provider outage"],
      ["off", "operator", "ops:on-call", "recovered"],
    ]);
  });

  it("6a (privileges). no runtime role can read, lock or write kill_switch_locks", async () => {
    expect(
      (await queryRows<{ k: string }>(pgx.admin, sql`select scope_key as k from kill_switch_locks`))
        .map((r) => r.k)
        .sort(),
    ).toEqual(["global", `org:${ten.A.org}`, `org:${ten.C.org}`].sort());
    for (const role of ["levyrail_app", "levyrail_auth"])
      for (const q of [
        sql`select 1 from kill_switch_locks`,
        sql`select 1 from kill_switch_locks where scope_key = 'global' for share`,
        sql`select 1 from kill_switch_locks where scope_key = 'global' for update`,
        sql`insert into kill_switch_locks values ('org:00000000-0000-0000-0000-000000000000')`,
        sql`update kill_switch_locks set scope_key = scope_key`,
        sql`delete from kill_switch_locks`,
        sql`lock table kill_switch_locks in access exclusive mode`,
        sql`lock table kill_switches in share mode`,
        sql`select kill_switch_covering(${ten.A.org}::uuid, null)`,
      ])
        await expectDbError(
          pgx.admin.transaction(async (tx) => {
            await tx.execute(sql.raw(`set local role ${role}`));
            await tx.execute(q);
          }),
          /permission denied/,
        );
  });

  it("9. actions.api_key_id: a key of the action's org, or none; never changed", async () => {
    const { A } = ten;
    const propose = (name: string, apiKeyId: string | null) =>
      withOrg(app, A.org, async (tx) => {
        const w = await workflow(tx, A, name);
        const [row] = await tx
          .insert(actions)
          .values({
            orgId: A.org,
            workflowId: w.id,
            type: "cms.publish_post",
            agentId: A.agent,
            apiKeyId,
            idempotencyKey: name,
            fingerprint: hex(name),
            siteId: A.site,
            postId: w.postId,
            draftVersion: "2027-03-04T09:00:00",
            sourceDraftDigest: hex("draft"),
            snapshotSchema: "levyrail.cms_publish.v1",
            snapshotHash: hex(name),
            expiresAt: new Date(T0.getTime() + 3_600_000),
          })
          .returning();
        return row;
      });
    await expectDbError(propose("other-org", keys.B1), /cross-tenant reference: api_key_id/);
    await expectDbError(propose("unknown", crypto.randomUUID()), /cross-tenant|foreign key/);
    // An org the session cannot see is refused by row-level security BEFORE the key is looked
    // at: the answer is the same whoever owns the key, so no key's org can be probed (#150).
    const w = await withOrg(app, A.org, (tx) => workflow(tx, A, "probe"));
    const probes: string[] = [];
    for (const k of [keys.B1, keys.A1, crypto.randomUUID()])
      probes.push(
        await failure(
          withOrg(app, A.org, (tx) =>
            tx.insert(actions).values({
              orgId: ten.B.org,
              workflowId: w.id,
              type: "cms.publish_post",
              agentId: A.agent,
              apiKeyId: k,
              idempotencyKey: "probe",
              fingerprint: hex("probe"),
              siteId: A.site,
              postId: w.postId,
              draftVersion: "2027-03-04T09:00:00",
              sourceDraftDigest: hex("draft"),
              snapshotSchema: "levyrail.cms_publish.v1",
              snapshotHash: hex("probe"),
              expiresAt: new Date(T0.getTime() + 3_600_000),
            }),
          ),
        ),
      );
    expect(probes[0]).toMatch(/row-level security policy for table "actions"/);
    expect(new Set(probes.map((m) => m.replace(/^.*<- /s, ""))).size).toBe(1);
    const withKey = await propose("with-key", keys.A1);
    expect(withKey?.apiKeyId).toBe(keys.A1);
    expect((await propose("no-key", null))?.apiKeyId).toBeNull();
    for (const v of [sql`${keys.A2}::uuid`, sql`null`])
      await expectDbError(
        pgx.admin.execute(
          sql`update actions set api_key_id = ${v} where id = ${withKey?.id ?? ""}::uuid`,
        ),
        /state changes only through action_events/,
      );
  });
});
