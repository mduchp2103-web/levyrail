// REAL POSTGRES: erasing a person who is a member of someone else's organization (ADR-017a §2.7a).
// Two accounts, X and Y, each with a holder and a client org. Pat holds Y and is also an approver in
// X's client, with everything the table of §2.7a names. Y's content is erased; in X's client only
// what is Pat's changes, and all the rest stays byte for byte.
import { randomUUID } from "node:crypto";
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  decideApproval,
  decideByChatPress,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;

interface Account {
  id: string;
  client: DelegatedTenant;
  holder: string;
}
interface Person {
  id: string;
  mail: string;
  name: string;
}

describePg("erase_account of a member of another account (ADR-017a §2.7a, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });
  const admin = <T = unknown>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);

  const person = async (word: string): Promise<Person> => {
    const tag = `${word}${String(++n)}x${randomUUID().slice(0, 8)}`;
    const p = { id: randomUUID(), mail: `${tag}@mail.example`, name: `Name-${tag}` };
    await admin(sql`insert into people (id, email) values (${p.id}::uuid, ${p.mail})`);
    return p;
  };
  const join = async (org: string, p: Person, role: string): Promise<string> => {
    const id = randomUUID();
    await admin(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${id}::uuid, ${org}::uuid, ${p.name}, ${p.id}::uuid, ${role})`,
    );
    return id;
  };
  /** An account org with its holder (an owner in its one client). */
  const account = async (word: string): Promise<Account> => {
    const id = await createOrg(pgx.admin, `${word}-${String(++n)} account`, "platform");
    const client = await delegatedTenant(pgx, `${word}${String(n)}`, 100_000_000n);
    await admin(
      sql`update organizations set parent_org_id = ${id}::uuid, kind = 'seller', holder_person_id = null
           where id = ${client.org}::uuid`,
    );
    const [h] = await admin<{ p: string }>(
      sql`update organizations set holder_person_id = (select person_id from users where id = ${client.user}::uuid)
           where id = ${id}::uuid returning holder_person_id as p`,
    );
    return { id, client, holder: h?.p ?? "" };
  };
  const hold = async (a: Account, p: Person) => {
    await join(a.client.org, p, "owner");
    // The account is Pat's alone: the fixture's own person is no member of it any more.
    await admin(
      sql`update organizations set holder_person_id = ${p.id}::uuid where id = ${a.id}::uuid`,
    );
    await admin(sql`update people set deleted_at = now() where id = ${a.holder}::uuid`);
  };
  const lock = (org: string) =>
    pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [org]);
  const erase = async (p: string, dry = false) =>
    Object.fromEntries(
      (
        await pgx.adminPool.query<{ class: string; rows: string }>(
          "select class, rows from erase_account($1::uuid, 'operator one', 'customer request #1', $2)",
          [p, dry],
        )
      ).rows.map((r) => [r.class, Number(r.rows)]),
    );
  const requestOf = async (p: string) =>
    (
      await admin<{ scope: string; orgs: string[]; counts: Record<string, number> }>(
        sql`select scope, org_ids::text[] as orgs, counts from erasure_requests where person_id = ${p}::uuid`,
      )
    )[0];
  const propose = (t: DelegatedTenant) => {
    const now = new Date();
    return withOrg(pgx.app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `je-${randomUUID()}`,
          type: "http.request",
          payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Order" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
          chatButtons: true,
        },
        now,
      ),
    );
  };
  /** A live Telegram chat of `user`, on, with an alert destination. */
  const chat = async (t: DelegatedTenant, user: string, name: string) => {
    const id = randomUUID();
    const number = `7${String(++n).padStart(5, "0")}${String(Date.now()).slice(-6)}`;
    await admin(
      sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
          values (${id}::uuid, ${t.org}::uuid, ${user}::uuid, 'telegram', ${number}, ${number}, ${`@${name}`}, 'pending', now())`,
    );
    await admin(
      sql`update chat_identities set state = 'live', confirmed_at = now() where id = ${id}::uuid`,
    );
    await admin(
      sql`insert into notification_settings (org_id, chat_enabled, updated_at) values (${t.org}::uuid, true, now())
          on conflict (org_id) do update set chat_enabled = true`,
    );
    await admin(
      sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
          values (gen_random_uuid(), ${t.org}::uuid, 'telegram', ${number}, '{kill_switch_on}', true, now())`,
    );
    return { id, number };
  };
  const key = async (
    t: DelegatedTenant,
    o: { user?: string; agent?: string; by?: string },
  ): Promise<string> => {
    const id = randomUUID();
    const tag = id.slice(0, 8);
    await withOrg(pgx.admin, t.org, async (tx) => {
      await tx.execute(sql`select set_config('levyrail.max_live_keys', '100', true)`);
      await tx.execute(sql`insert into api_keys (id, org_id, prefix, secret_hash, scopes, agent_id, user_id, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${`lr_test_${tag}`}, ${hex(tag)}, '{actions:read}',
                  ${o.agent ?? null}::uuid, ${o.user ?? null}::uuid, ${o.by ?? null}::uuid)`);
    });
    return id;
  };
  /** Everything §2.7a names, for `p` in the client org `t`. */
  const belongings = async (t: DelegatedTenant, p: Person, role = "approver") => {
    const user = await join(t.org, p, role);
    const c = await chat(t, user, p.name);
    const session = randomUUID();
    await admin(
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          values (${session}::uuid, ${t.org}::uuid, ${user}::uuid, ${p.id}::uuid, ${hex(`s${session}`)}, ${hex("ip")},
                  now(), now() + interval '1 hour')`,
    );
    await admin(
      sql`insert into oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id, host)
          values (gen_random_uuid(), 'connect', 'shopify', ${hex(`st${session}`)}, ${hex("ip")}, now(), now() + interval '10 minutes',
                  ${t.org}::uuid, ${user}::uuid, ${session}::uuid, 'shop.myshopify.com')`,
    );
    for (const used of [false, true])
      await admin(
        sql`insert into chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at, used_at)
            values (gen_random_uuid(), ${t.org}::uuid, ${user}::uuid, 'telegram', ${hex(`c${session}${String(used)}`)}, now(),
                    now() + interval '10 minutes', ${used ? new Date().toISOString() : null}::timestamptz)`,
      );
    await admin(
      sql`insert into email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at, used_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${user}::uuid, ${p.mail}, ${hex(`e${session}`)}, now(),
                  now() + interval '1 hour', now())`,
    );
    await admin(
      sql`insert into notification_destinations (id, org_id, channel, destination, events, enabled, created_at)
          values (gen_random_uuid(), ${t.org}::uuid, 'email', ${p.mail}, '{kill_switch_on}', true, now())`,
    );
    await admin(
      sql`insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, status, attempt, created_at, expires_at, next_attempt_at)
          values (gen_random_uuid(), ${t.org}::uuid, 'weekly_report', 'email', ${p.mail}, gen_random_uuid(), 'pending', 0,
                  now(), now() + interval '1 hour', now())`,
    );
    const own = await key(t, { user, by: user });
    const agentKey = await key(t, { agent: t.agent, by: user });
    return { user, chat: c, own, agentKey };
  };
  /** Every row of the org in every table with an org_id, as text, by table. */
  const rowsOf = async (org: string) => {
    const out = new Map<string, Set<string>>();
    for (const { t } of await admin<{ t: string }>(
      sql`select c.table_name as t from information_schema.columns c
            join information_schema.tables b on b.table_name = c.table_name and b.table_schema = 'public' and b.table_type = 'BASE TABLE'
           where c.table_schema = 'public' and c.column_name = 'org_id' order by 1`,
    )) {
      const rows = await admin<{ j: string }>(
        sql`select to_jsonb(x)::text as j from ${sql.identifier(t)} x where x.org_id = ${org}::uuid`,
      );
      out.set(t, new Set(rows.map((r) => r.j)));
    }
    return out;
  };
  const changed = (a: Map<string, Set<string>>, b: Map<string, Set<string>>) => {
    const out: Record<string, [gone: number, fresh: number]> = {};
    for (const [t, was] of a) {
      const now = b.get(t) ?? new Set<string>();
      const gone = [...was].filter((r) => !now.has(r)).length;
      const fresh = [...now].filter((r) => !was.has(r)).length;
      if (gone + fresh > 0) out[t] = [gone, fresh];
    }
    return out;
  };
  const hits = (m: Map<string, Set<string>>, words: string[]) =>
    [...m].flatMap(([t, rows]) =>
      [...rows].filter((r) => words.some((w) => r.includes(w))).map(() => t),
    );

  /** Pat holds Y and is an approver in X's client; an action of X waits for an answer. */
  const world = async () => {
    const [x, y] = [await account("xeno"), await account("yara")];
    const pat = await person("pat");
    await hold(y, pat);
    const colleague = await chat(x.client, x.client.user, "colleague");
    const mine = await belongings(x.client, pat);
    const proposed = await propose(x.client);
    return { x, y, pat, mine, colleague, action: proposed.actionId };
  };

  it("erases the own orgs; in the joined org only what is the person's changes", async () => {
    const { x, y, pat, mine, colleague } = await world();
    await lock(y.id);
    const before = await rowsOf(x.client.org);
    const other = await rowsOf(x.id);
    expect(hits(before, [pat.mail, pat.name, mine.chat.number]).length).toBeGreaterThan(5);
    const j = `joined:${x.client.org}:`;
    const expected = {
      [`${j}api_keys_revoked`]: 2,
      [`${j}oauth_flows_deleted`]: 1,
      [`${j}sessions_deleted`]: 1,
      [`${j}chat_link_codes_deleted`]: 1,
      [`${j}email_checks_deleted`]: 1,
      [`${j}chat_deliveries_deleted`]: 2, // the prompt's message and the weekly report
      [`${j}approval_prompts_deleted`]: 1,
      [`${j}notification_destinations_deleted`]: 2,
      [`${j}chat_identities_deleted`]: 1,
      [`${j}users`]: 1,
    };

    const dry = await erase(pat.id, true);
    expect(dry).toMatchObject(expected);
    expect(changed(before, await rowsOf(x.client.org))).toEqual({});
    expect(await requestOf(pat.id)).toBeUndefined();

    expect(await erase(pat.id)).toEqual(dry);
    const after = await rowsOf(x.client.org);
    expect(changed(before, after)).toEqual({
      api_keys: [2, 2],
      api_key_events: [0, 2],
      auth_events: [0, 2], // the same two revocations
      approval_prompts: [1, 0],
      chat_deliveries: [2, 0],
      chat_identities: [1, 0],
      chat_link_codes: [1, 0],
      email_checks: [1, 0],
      notification_destinations: [2, 0],
      notification_settings_events: [0, 1],
      oauth_flows: [1, 0],
      sessions: [1, 0],
      users: [1, 1],
    });
    expect(changed(other, await rowsOf(x.id))).toEqual({});
    expect(hits(after, [pat.mail, pat.name, mine.chat.number])).toEqual([]);
    // The colleague's chat, prompt and destination are still there.
    expect(hits(after, [colleague.number]).sort()).toEqual([
      "chat_deliveries",
      "chat_identities",
      "notification_destinations",
    ]);
    const [event] = await admin<{ actor: string; before: number; after: number }>(
      sql`select actor_user_id as actor, jsonb_array_length(before->'destinations') as before,
                 jsonb_array_length(after->'destinations') as after
            from notification_settings_events where org_id = ${x.client.org}::uuid`,
    );
    expect(event).toEqual({ actor: mine.user, before: 3, after: 1 });
    const names = await admin<{ id: string; name: string; marked: boolean }>(
      sql`select g.id, g.name, exists (select 1 from org_content_erasures e where e.org_id = g.id) as marked
            from organizations g where g.id in (${x.id}::uuid, ${x.client.org}::uuid, ${y.id}::uuid, ${y.client.org}::uuid)`,
    );
    for (const g of names) {
      const own = g.id === y.id || g.id === y.client.org;
      expect([g.name === "Erased account", g.marked]).toEqual([own, own]);
    }
    // The record: the own orgs by id, the joined org only as numbers.
    const r = await requestOf(pat.id);
    expect(r?.scope).toBe("own_and_joined");
    expect(r?.orgs.sort()).toEqual([y.id, y.client.org].sort());
    expect(r?.counts["joined:api_keys_revoked"]).toBe(2);
    expect(JSON.stringify(r)).not.toContain(x.client.org);

    // A second run changes nothing and records nothing.
    const again = await erase(pat.id);
    expect(Object.keys(again).filter((c) => c.startsWith("again:"))).toEqual([]);
    expect(changed(after, await rowsOf(x.client.org))).toEqual({});
  });

  /** Setup only: what the worker would do with the open jobs (of one action). */
  const endJobs = (org: string, action?: string) =>
    pgx.adminPool.query(`do $$ begin
      set local session_replication_role = replica;
      update jobs set status = 'done' where org_id = '${org}' ${action === undefined ? "" : `and action_id = '${action}'`};
    end $$`);

  it("afterwards the other account's holder can be erased: an erased person is no member", async () => {
    const { x, y, pat } = await world();
    await lock(y.id);
    await erase(pat.id);
    const roots = await admin<{ id: string }>(
      sql`select org_id as id from erasure_roots(${x.holder}::uuid)`,
    );
    expect(roots.map((r) => r.id).sort()).toEqual([x.id, x.client.org].sort());
    await lock(x.id);
    await endJobs(x.client.org);
    await erase(x.holder);
    expect((await requestOf(x.holder))?.scope).toBe("own_only");
  });

  it("a person with no own org is erased, again after a restore, and a person in no org at all", async () => {
    const x = await account("xeno");
    const z = await account("zeta");
    const guest = await person("guest");
    await belongings(x.client, guest);
    await belongings(z.client, guest);
    const ran = await erase(guest.id);
    expect(ran.people).toBe(1);
    expect(await requestOf(guest.id)).toMatchObject({ scope: "joined_only", orgs: [] });

    // A backup from before the erasure: the person, the name and the address are back, the record is not.
    await pgx.adminPool.query(`do $$ begin
      set local session_replication_role = replica;
      delete from erasure_requests where person_id = '${guest.id}';
      update people set deleted_at = null, email = '${guest.mail}' where id = '${guest.id}';
      update users set display_name = '${guest.name}' where person_id = '${guest.id}';
    end $$`);
    expect(await erase(guest.id)).toMatchObject({
      people: 1,
      [`joined:${x.client.org}:users`]: 1,
      [`joined:${z.client.org}:users`]: 1,
    });
    expect(hits(await rowsOf(x.client.org), [guest.mail, guest.name])).toEqual([]);

    const alone = await person("alone");
    expect((await erase(alone.id)).people).toBe(1);
    expect(await requestOf(alone.id)).toMatchObject({ scope: "joined_only", orgs: [] });
    await expectDbError(erase(randomUUID()), /no_such_person/);
  });

  it("an empty list of orgs is stored exactly with joined_only", async () => {
    const p = await person("row");
    const o = await createOrg(pgx.admin, "row");
    const put = (scope: string, orgs: string) =>
      admin(
        sql`insert into erasure_requests (id, person_id, org_ids, scope, email_sha256, requested_by, reason, counts)
            values (gen_random_uuid(), ${p.id}::uuid, ${orgs}::uuid[], ${scope}, ${hex("m")}, 'op', 'asked', '{}')`,
      );
    await expectDbError(put("own_only", "{}"), /erasure_requests_org_ids/);
    await expectDbError(put("joined_only", `{${o}}`), /erasure_requests_org_ids/);
    await expectDbError(put("other", `{${o}}`), /erasure_requests_scope_known/);
  });

  /** Runs `f` while another session holds the org's row and its erasure rows: a call that locks would wait. */
  const unlocked = async (org: string, f: () => Promise<unknown>) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from organizations where id = $1 for update", [org]);
      await c.query("select 1 from erasure_gates where org_id = $1 for update", [org]);
      await f();
    } finally {
      await c.query("rollback");
      c.release();
    }
  };

  it("refuses the last owner of a joined org before any lock; an erased co-owner does not count", async () => {
    const x = await account("xeno");
    const [one, two] = [await person("one"), await person("two")];
    await belongings(x.client, one, "owner");
    await belongings(x.client, two, "owner");
    await admin(sql`update users set role = 'approver' where id = ${x.client.user}::uuid`);
    const before = await rowsOf(x.client.org);
    await erase(one.id, true); // two is still an owner
    await erase(one.id);
    await unlocked(x.client.org, () => expectDbError(erase(two.id), /refused_last_owner/));
    expect(hits(before, [two.mail])).toEqual(hits(await rowsOf(x.client.org), [two.mail]));
    await admin(sql`update users set role = 'owner' where id = ${x.client.user}::uuid`);
    expect((await erase(two.id)).people).toBe(1);
  });

  it("refuses an account with no recorded holder, and one that another live person shares, before any lock", async () => {
    const { x, y, pat } = await world();
    await admin(sql`update organizations set holder_person_id = null where id = ${x.id}::uuid`);
    await unlocked(x.client.org, () => expectDbError(erase(pat.id), /refused_no_holder/));
    await admin(
      sql`update organizations set holder_person_id = ${x.holder}::uuid where id = ${x.id}::uuid`,
    );
    await belongings(y.client, await person("partner"));
    await unlocked(y.client.org, () => expectDbError(erase(pat.id), /refused_shared_account/));
    expect(await requestOf(pat.id)).toBeUndefined();
  });

  it("an open job under the person's own key in a joined org refuses; a colleague's does not", async () => {
    const { x, y, pat, mine } = await world();
    await lock(y.id);
    const colleagues = await key(x.client, { user: x.client.user, by: x.client.user });
    const job = async (apiKey: string) => {
      const { actionId } = await propose(x.client);
      await pgx.adminPool.query(`do $$ begin
        set local session_replication_role = replica;
        update actions set api_key_id = '${apiKey}' where id = '${actionId}';
        insert into jobs (id, org_id, kind, action_id, status, run_after, claims, created_at)
          values (gen_random_uuid(), '${x.client.org}', 'verify', '${actionId}', 'queued', now(), 0, now());
      end $$`);
      return actionId;
    };
    await job(colleagues);
    const own = await job(mine.own);
    await expectDbError(erase(pat.id), new RegExp(`refused_active_actions org=${x.client.org}`));
    expect(await requestOf(pat.id)).toBeUndefined();
    await endJobs(x.client.org, own);
    expect((await erase(pat.id)).people).toBe(1);
  });

  it("two erasures at once, crosswise: no deadlock", async () => {
    const [v, w] = [await account("vega"), await account("wren")];
    const [a, b] = [await person("ann"), await person("bob")];
    const [s, t] = [await account("sol"), await account("tau")];
    await hold(s, a);
    await hold(t, b);
    for (const p of [a, b]) for (const o of [v, w]) await belongings(o.client, p);
    for (const o of [s, t]) await lock(o.id);
    const ran = await Promise.all([erase(a.id), erase(b.id)]);
    expect(ran.map((r) => r.people)).toEqual([1, 1]);

    // Each a member of the other's client: both accounts are shared, and both are told so.
    const [c, d] = [await person("cat"), await person("dan")];
    await hold(v, c);
    await hold(w, d);
    await belongings(v.client, d);
    await belongings(w.client, c);
    for (const o of [v, w]) await lock(o.id);
    await Promise.all([c, d].map((p) => expectDbError(erase(p.id), /refused_shared_account/)));
  }, 60_000);

  const waiting = async () => {
    for (let i = 0; ; i++) {
      const [q] = await admin<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if ((q?.n ?? 0) > 0) return;
      if (i > 200) throw new Error("nobody waited");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const promptOf = async (action: string, identity: string) =>
    (
      await admin<{ id: string }>(
        sql`select id from approval_prompts where action_id = ${action}::uuid and identity_id = ${identity}::uuid`,
      )
    )[0]?.id ?? "";

  it("an approval in flight first: the erasure waits for it, and it stands", async () => {
    const { x, y, pat, mine, action } = await world();
    await lock(y.id);
    const prompt = await promptOf(action, mine.chat.id);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let pressed = () => {};
    const isPressed = new Promise<void>((r) => (pressed = r));
    const press = withOrg(pgx.app, x.client.org, async (tx: Db) => {
      const r = await decideByChatPress(tx, {
        promptId: prompt,
        userId: mine.user,
        decision: "approve",
        channel: "telegram",
        now: new Date(),
      });
      pressed();
      await gate;
      return r.outcome;
    });
    await Promise.race([isPressed, press]);
    const erasure = erase(pat.id);
    await waiting();
    release();
    expect(await press).toBe("approved");
    expect((await erasure)[`joined:${x.client.org}:approval_prompts_deleted`]).toBe(1);
    const [a] = await admin<{ who: string; name: string }>(
      sql`select a.approver_user_id as who, u.display_name as name from approvals a join users u on u.id = a.approver_user_id
           where a.action_id = ${action}::uuid`,
    );
    expect(a).toEqual({ who: mine.user, name: "Erased account" });
  });

  it("the erasure first: the person's press finds nothing, a colleague's decision goes through", async () => {
    const { x, y, pat, mine, action } = await world();
    await lock(y.id);
    const prompt = await promptOf(action, mine.chat.id);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query(
        "select * from erase_account($1, 'operator one', 'customer request #1', false)",
        [pat.id],
      );
      const press = withOrg(pgx.app, x.client.org, (tx) =>
        decideByChatPress(tx, {
          promptId: prompt,
          userId: mine.user,
          decision: "approve",
          channel: "telegram",
          now: new Date(),
        }),
      );
      const [hash] = await admin<{ h: string }>(
        sql`select snapshot_hash as h from actions where id = ${action}::uuid`,
      );
      const decision = withOrg(pgx.app, x.client.org, (tx) =>
        decideApproval(
          tx,
          { orgId: x.client.org, userId: x.client.user },
          action,
          { decision: "approve", snapshotHash: hash?.h ?? "" },
          new Date(),
        ),
      );
      await waiting();
      await c.query("commit");
      expect((await press).outcome).toBe("identity_not_live");
      expect(await decision).toBe("approved");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("the name guard opens for the owner's erasure of that person only", async () => {
    const { x, pat, mine } = await world();
    const attempt = async (
      role: string | null,
      settings: [string, string][],
      set: string,
      user = mine.user,
    ) => {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        for (const [k, v] of [["app.org_id", x.client.org], ...settings])
          await c.query("select set_config($1, $2, true)", [k, v]);
        if (role !== null) {
          await c.query(`grant update on users to ${role}`);
          await c.query(`set local role ${role}`);
        }
        await c.query(`update users set ${set} where id = $1`, [user]);
        return "changed";
      } catch (e) {
        return (e as Error).message;
      } finally {
        await c.query("rollback");
        c.release();
      }
    };
    const on: [string, string] = ["levyrail.erasure", "on"];
    const who: [string, string] = ["levyrail.erasure_person", pat.id];
    const name = "display_name = 'Erased account'";
    // A runtime role stops at the guard's helper, which only the owner may run.
    const refused = /append-only|permission denied for function erasure_change_ok/;
    expect(await attempt(null, [on, who], name)).toBe("changed");
    for (const role of ["levyrail_app", "levyrail_worker"])
      expect(await attempt(role, [on, who], name)).toMatch(refused);
    expect(await attempt(null, [on], name)).toMatch(refused);
    expect(await attempt(null, [who], name)).toMatch(refused);
    expect(await attempt(null, [on, who], "display_name = 'Somebody'")).toMatch(refused);
    expect(await attempt(null, [on, who], `${name}, created_at = now()`)).toMatch(refused);
    expect(await attempt(null, [on, who], name, x.client.user)).toMatch(refused);
  });

  it("no runtime role can run the new functions", async () => {
    expect(
      await admin(
        sql`select p.proname, r.name from pg_proc p,
                   unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth']) as r(name)
             where p.proname in ('erasure_orgs', 'erasure_refusal', 'erasure_apply_joined')
               and has_function_privilege(r.name, p.oid, 'execute')`,
      ),
    ).toEqual([]);
  });
});
