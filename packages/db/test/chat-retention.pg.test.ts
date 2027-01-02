// REAL POSTGRES: auth_housekeeping() and the chat (ADR-005 §2.8). A chat link goes 30 days after it
// was removed, or after it was made if it was never confirmed, with its prompts and their messages;
// a message of the queue goes 30 days after the last moment it could be sent. Tenants A and B carry
// rows of the same ages, written by the owner with the triggers off (the write paths stamp the
// database clock, and nothing here waits a month).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { authHousekeeping, withOrg } from "../src/index.js";
import { type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const KS = ["A", "B"] as const;
type K = (typeof KS)[number];
const OVER = "720 hours 1 minute";
const INSIDE = "719 hours 59 minutes";

describePg("auth_housekeeping(): chat links and chat messages (real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, Tenant & { action: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of KS) {
      const org = await createOrg(pgx.admin, `cr-${k}`);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 1, org));
      const a = await withOrg(pgx.app, org, async (tx) => {
        const wf = await workflow(tx, t, `cr-${k}`);
        return (await action(tx, t, wf, `cr-${k}`)).id;
      });
      ten[k] = { ...t, action: a };
    }
  });
  afterAll(async () => pgx.close());
  /** Rows as they would be after weeks: the triggers are off. */
  const aged = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  beforeEach(async () => {
    for (const t of ["chat_prompt_edits", "chat_deliveries", "approval_prompts", "chat_identities"])
      await aged(sql`delete from ${sql.identifier(t)}`);
  });

  const link = async (k: K, state: "pending" | "live" | "revoked", ago: string) => {
    const id = randomUUID();
    const number = `8${String(++n).padStart(8, "0")}`;
    await aged(sql`
      insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label,
                                   state, linked_at, confirmed_at, revoked_at)
      select ${id}::uuid, ${ten[k].org}::uuid, ${ten[k].user}::uuid, 'telegram', ${number}, ${number}, '@owner', ${state},
             case when ${state} = 'revoked' then x.t - interval '400 days' else x.t end,
             case when ${state} = 'pending' then null else x.t - interval '399 days' end,
             case when ${state} = 'revoked' then x.t end
        from (select clock_timestamp() - ${ago}::interval as t) x`);
    return { id, number };
  };
  const prompt = async (k: K, to: { id: string }) => {
    const id = randomUUID();
    await aged(sql`
      insert into approval_prompts (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at)
      values (${id}::uuid, ${ten[k].org}::uuid, ${ten[k].action}::uuid, ${to.id}::uuid, 'telegram', ${"a".repeat(64)}, true,
              now() - interval '500 days', now() - interval '499 days')`);
    return id;
  };
  /** A message whose last moment was `ago` before now. */
  const message = async (
    k: K,
    o: { ago: string; status?: string; to?: string; prompt?: string },
  ) => {
    const id = randomUUID();
    const status = o.status ?? "sent";
    await aged(sql`
      insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
                                   created_at, expires_at, next_attempt_at, claimed_at, provider_message_id, failure_reason, finished_at)
      select ${id}::uuid, ${ten[k].org}::uuid, ${o.prompt === undefined ? "weekly_report" : "approval_pending"},
             ${o.prompt === undefined ? "email" : "telegram"}, ${o.to ?? `${id}@mail.example`}, ${o.prompt ?? id}::uuid,
             ${o.prompt ?? null}::uuid, ${status}, ${status === "pending" ? 0 : 1}, x.t - interval '1 hour', x.t, x.t - interval '1 hour',
             case when ${status} <> 'pending' then x.t - interval '50 minutes' end,
             case when ${status} = 'sent' then '77' end,
             case when ${status} = 'failed' then 'rejected' when ${status} = 'unknown' then 'no_answer_recorded' end,
             case when ${status} in ('sent', 'failed') then x.t - interval '49 minutes' end
        from (select clock_timestamp() - ${o.ago}::interval as t) x`);
    return id;
  };
  const left = async (table: string) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from ${sql.identifier(table)} order by id`,
      )
    ).map((r) => r.id);

  it("a removed or never confirmed link goes after 30 days and not before; a live one stays, in both tenants", async () => {
    const kept: string[] = [];
    for (const k of KS) {
      await link(k, "revoked", OVER);
      await link(k, "pending", OVER);
      kept.push((await link(k, "revoked", INSIDE)).id, (await link(k, "pending", INSIDE)).id);
      kept.push((await link(k, "live", "900 days")).id);
    }
    await authHousekeeping(pgx.app);
    expect(await left("chat_identities")).toEqual(kept.sort());
  });

  it("each tenant's link goes by its own time", async () => {
    await link("A", "revoked", OVER);
    const b = await link("B", "revoked", "1 hour");
    await authHousekeeping(pgx.app);
    expect(await left("chat_identities")).toEqual([b.id]);
  });

  it("with the link go its prompts, their messages and their edits; the decision and its events stay", async () => {
    const ledger = () =>
      queryRows(
        pgx.admin,
        sql`select (select jsonb_agg(to_jsonb(a) order by a.id) from actions a) as actions,
                   (select jsonb_agg(to_jsonb(e) order by e.id) from action_events e) as events`,
      );
    const gone = await link("A", "revoked", OVER);
    const stays = await link("B", "live", "900 days");
    const kept: string[] = [];
    for (const [k, l] of [
      ["A", gone],
      ["B", stays],
    ] as const) {
      const p = await prompt(k, l);
      // A message younger than the limit: it goes with its link only.
      const d = await message(k, { ago: INSIDE, to: l.number, prompt: p });
      await aged(sql`
        insert into chat_prompt_edits (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at, finished_at)
        values (gen_random_uuid(), ${ten[k].org}::uuid, ${d}::uuid, ${ten[k].action}::uuid, 'done', 1, now(), now(), now())`);
      if (k === "B") kept.push(p, d);
    }
    const before = await ledger();
    await authHousekeeping(pgx.app);
    expect([...(await left("approval_prompts")), ...(await left("chat_deliveries"))]).toEqual(kept);
    expect(await left("chat_prompt_edits")).toHaveLength(1);
    expect(await ledger()).toEqual(before);
  });

  it("a message goes 30 days after its last moment, whatever became of it, and not before", async () => {
    const kept: string[] = [];
    for (const k of KS)
      for (const status of ["pending", "sent", "failed", "unknown"]) {
        await message(k, { ago: OVER, status });
        kept.push(await message(k, { ago: INSIDE, status }));
      }
    // The prompt of a live link stays when its old message goes.
    const p = await prompt("A", await link("A", "live", "900 days"));
    await message("A", { ago: OVER, prompt: p, to: "8999" });
    await authHousekeeping(pgx.app);
    expect(await left("chat_deliveries")).toEqual(kept.sort());
    expect(await left("approval_prompts")).toEqual([p]);
  });

  it("an org whose erasure is under way is left to it, and the sweep does not wait", async () => {
    const a = await link("A", "revoked", OVER);
    await link("B", "revoked", OVER);
    const d = await message("A", { ago: OVER });
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [ten.A.org]);
      await authHousekeeping(pgx.app);
      expect([await left("chat_identities"), await left("chat_deliveries")]).toEqual([[a.id], [d]]);
    } finally {
      await c.query("rollback");
      c.release();
    }
    await authHousekeeping(pgx.app);
    expect([await left("chat_identities"), await left("chat_deliveries")]).toEqual([[], []]);
  });

  it("no runtime role can run the sweep by itself", async () => {
    expect(
      await queryRows(
        pgx.admin,
        sql`select p.proname, r.name from pg_proc p,
                   unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth']) as r(name)
             where p.proname in ('chat_retire', 'chat_retention') and has_function_privilege(r.name, p.oid, 'execute')`,
      ),
    ).toEqual([]);
  });
});
