// REAL POSTGRES: approval prompts in chat and the press of their buttons (migration 0077; f2
// spec §3, §4 and §8 tests 3 to 5; ADR-013 §4 tests 7 and 8) under role levyrail_app. Two
// tenants, two users each.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  approvalPrompts,
  approvals,
  cancelAction,
  confirmChatIdentity,
  decideApproval,
  decideByChatPress,
  listChatIdentities,
  offerChatApproval,
  proposeGenericAction,
  redeemChatLinkCode,
  resolveChatPress,
  revokeChatIdentity,
  startChatLink,
  users,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describePg("approval prompts in chat and their buttons (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant & { second: string }>;
  /** The Telegram account of each tenant's first user, live. */
  const account = { A: "7001", B: "8001" } as const;
  const identity = {} as Record<K, string>;
  let n = 0;

  /** A chat identity of `userId` for the Telegram account `externalId`; live unless told not to. */
  const link = async (
    k: K,
    userId: string,
    externalId: string,
    o: { destination?: string; confirm?: boolean } = {},
  ) => {
    const c = hex(`code:${String(++n)}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: "telegram", codeHmac: c, ttlSeconds: 600 }),
    );
    expect(
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId,
        destination: o.destination ?? externalId,
        destinationLabel: `@h${externalId}`,
        codeHmac: c,
      }),
    ).toBe("pending");
    const mine = await withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
    const identityId = mine.find((i) => i.state === "pending")?.id ?? "";
    if (o.confirm !== false)
      expect(
        await withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId })),
      ).toBe("live");
    return identityId;
  };
  const settings = (k: K, chatEnabled: boolean, ceiling: [bigint, string] | null = null) =>
    withOrg(app, ten[k].org, (tx) =>
      writeNotificationSettings(tx, {
        userId: ten[k].user,
        chatEnabled,
        chatCeiling: ceiling === null ? null : { amountMicros: ceiling[0], currency: ceiling[1] },
        destinations: [],
      }),
    );
  /** A pending http.request of tenant k with an estimate of `micros` USD micro-units. */
  const propose = (
    k: K,
    o: { micros?: string; chatButtons?: boolean; expiresInMs?: number } = {},
  ) => {
    const now = new Date();
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `p-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: o.micros ?? "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + (o.expiresInMs ?? HOUR)),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          ...(o.chatButtons === undefined ? {} : { chatButtons: o.chatButtons }),
        },
        now,
      ),
    ).then((p) => p.actionId);
  };
  const prompts = (actionId: string) =>
    pgx.admin
      .select()
      .from(approvalPrompts)
      .where(sql`${approvalPrompts.actionId} = ${actionId}`);
  /** The one prompt of a new pending action of tenant k, with buttons. */
  const offered = async (k: K, o: Parameters<typeof propose>[1] = {}) => {
    const action = await propose(k, { chatButtons: true, ...o });
    const p = (await prompts(action)).find((x) => x.identityId === identity[k]);
    if (p === undefined) throw new Error("no prompt");
    return { action, prompt: p.id, hash: p.snapshotHash };
  };
  const press = (k: K, promptId: string, decision: "approve" | "reject", userId = ten[k].user) =>
    withOrg(app, ten[k].org, (tx) =>
      decideByChatPress(tx, { promptId, userId, decision, channel: "telegram", now: new Date() }),
    );
  const resolve = (
    promptId: string,
    externalId: string,
    provider: "telegram" | "slack" = "telegram",
  ) => resolveChatPress(app, { promptId, provider, externalId });
  const state = async (actionId: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status as s from actions where id = ${actionId}::uuid`,
      )
    )[0]?.s;
  const approvalsOf = (actionId: string) =>
    pgx.admin
      .select()
      .from(approvals)
      .where(sql`${approvals.actionId} = ${actionId}`);
  const refusals = async (k: K) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select coalesce(sum(refused), 0)::int as n, count(*)::int as r from chat_press_refusals
             where org_id = ${ten[k].org}::uuid`,
      )
    )[0];

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Cp${k}`, 1_000_000_000n);
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: t.org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
      identity[k] = await link(k, t.user, account[k]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    for (const k of ["A", "B"] as const) await settings(k, true);
  });

  it("a prompt and its delivery are written with the pending action, for each live private chat of the org, and only when chat is on", async () => {
    // Not offered to: a pending identity, a live identity whose chat is a group, the other org.
    await link("A", ten.A.second, "7002", { confirm: false });
    const group = await link("A", ten.A.second, "7003", { destination: "-1007003" });
    const action = await propose("A", { chatButtons: true });
    const [p, ...more] = await prompts(action);
    expect(more).toEqual([]);
    const [a] = await pgx.admin
      .select()
      .from(actions)
      .where(sql`${actions.id} = ${action}`);
    expect(a?.authorizationStatus).toBe("PENDING");
    expect(p).toMatchObject({
      orgId: ten.A.org,
      identityId: identity.A,
      provider: "telegram",
      snapshotHash: a?.snapshotHash,
      withButtons: true,
      expiresAt: a?.expiresAt,
      usedAt: null,
      outcome: null,
    });
    expect(p?.id).toMatch(UUID);
    expect(
      await queryRows(
        pgx.admin,
        sql`select d.org_id, d.kind, d.channel, d.destination, d.source_id, d.prompt_id, d.status, d.attempt,
                     d.expires_at = p.expires_at and d.next_attempt_at = d.created_at as times
                from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
               where p.action_id = ${action}::uuid`,
      ),
    ).toEqual([
      {
        org_id: ten.A.org,
        kind: "approval_pending",
        channel: "telegram",
        destination: account.A,
        source_id: p?.id,
        prompt_id: p?.id,
        status: "pending",
        attempt: 0,
        times: true,
      },
    ]);
    // Asking again makes nothing new; without the flag there are no buttons.
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        offerChatApproval(tx, { actionId: action, withButtons: true }),
      ),
    ).toBe(0);
    expect(await prompts(action)).toHaveLength(1);
    expect((await prompts(await propose("A")))[0]?.withButtons).toBe(false);
    // Another org's action: refused, whatever it is. An action that is no longer pending: nothing.
    await expectDbError(
      withOrg(app, ten.B.org, (tx) =>
        offerChatApproval(tx, { actionId: action, withButtons: true }),
      ),
      /no such action in this org/,
    );
    await withOrg(app, ten.A.org, (tx) =>
      cancelAction(tx, { orgId: ten.A.org, userId: ten.A.user }, action, new Date()),
    );
    await pgx.admin.execute(
      sql`delete from chat_deliveries where prompt_id = ${p?.id ?? ""}::uuid`,
    );
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.second, identityId: group }),
    );
    const third = await link("A", ten.A.second, "7004");
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        offerChatApproval(tx, { actionId: action, withButtons: true }),
      ),
    ).toBe(0);
    // A second live private chat gets its own prompt; chat off gets none.
    expect((await prompts(await propose("A"))).map((x) => x.identityId).sort()).toEqual(
      [identity.A, third].sort(),
    );
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.second, identityId: third }),
    );
    await settings("A", false);
    expect(await prompts(await propose("A", { chatButtons: true }))).toEqual([]);
    expect(await prompts(await propose("B", { chatButtons: true }))).toHaveLength(1);
  });

  it("a proposal that rolls back leaves no prompt and no delivery", async () => {
    const count = async () =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select (select count(*) from approval_prompts)::int + (select count(*) from chat_deliveries)::int as n`,
        )
      )[0]?.n;
    const before = await count();
    const own = async (tx: Db) =>
      (await queryRows<{ n: number }>(tx, sql`select count(*)::int as n from approval_prompts`))[0]
        ?.n ?? -1;
    await expect(
      withOrg(app, ten.A.org, async (tx) => {
        const inside = await own(tx);
        await proposeGenericAction(
          tx,
          { orgId: ten.A.org, agentId: ten.A.agent },
          {
            idempotencyKey: `rb-${String(++n)}`,
            type: "http.request",
            payload: {
              method: "POST",
              url: "https://api.example.com/v1/rolled-back",
              summary: "Rolled back",
            },
            estimate: { amount_micros: "1000", currency: "USD" },
            expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + HOUR),
            maxExpiresAt: new Date(Date.now() + 7 * 24 * HOUR),
            registry,
            refuseUnderKillSwitch: true,
            apiKeyId: ten.A.keys[0],
            chatButtons: true,
          },
          new Date(),
        );
        // Its own prompt is there inside the transaction...
        expect(await own(tx)).toBe(inside + 1);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await count()).toBe(before);
  });

  it("the ceiling bounds the estimate in its own currency, when the prompt is made", async () => {
    await settings("A", true, [1000n, "USD"]);
    expect(await prompts(await propose("A", { micros: "1000" }))).toHaveLength(1);
    expect(await prompts(await propose("A", { micros: "1001" }))).toEqual([]);
    await settings("A", true, [0n, "USD"]);
    expect(await prompts(await propose("A", { micros: "0" }))).toHaveLength(1);
    expect(await prompts(await propose("A", { micros: "1" }))).toEqual([]);
    // A ceiling in another currency: every estimate counts as above it.
    await settings("A", true, [1_000_000_000n, "EUR"]);
    expect(await prompts(await propose("A", { micros: "1" }))).toEqual([]);
    // B has no ceiling.
    expect(await prompts(await propose("B", { micros: "999999" }))).toHaveLength(1);
  });

  it("a press approves with the hash the prompt stored, once: later presses of either button answer the first outcome", async () => {
    const o = await offered("A");
    expect(await resolve(o.prompt, account.A)).toEqual({
      orgId: ten.A.org,
      userId: ten.A.user,
      actionId: o.action,
    });
    expect(await press("A", o.prompt, "approve")).toEqual({ outcome: "approved", first: true });
    expect(await state(o.action)).toBe("AUTHORIZED");
    expect(await approvalsOf(o.action)).toMatchObject([
      { decision: "approve", approverUserId: ten.A.user, snapshotHash: o.hash },
    ]);
    // The event keeps source "approval" and names the channel (ADR-013 §2.1).
    const events = await pgx.admin
      .select()
      .from(actionEvents)
      .where(
        sql`${actionEvents.actionId} = ${o.action} and ${actionEvents.toStatus} = 'AUTHORIZED'`,
      );
    expect(events).toMatchObject([
      { source: "approval", actorKind: "user", actorId: ten.A.user, data: { channel: "telegram" } },
    ]);
    for (const d of ["approve", "reject"] as const)
      expect(await press("A", o.prompt, d)).toEqual({ outcome: "approved", first: false });
    expect(await approvalsOf(o.action)).toHaveLength(1);
    expect((await prompts(o.action))[0]).toMatchObject({ outcome: "approved" });
    expect((await prompts(o.action))[0]?.usedAt).not.toBeNull();

    const r = await offered("A");
    expect(await press("A", r.prompt, "reject")).toEqual({ outcome: "rejected", first: true });
    expect(await state(r.action)).toBe("REJECTED");
    expect(await press("A", r.prompt, "approve")).toEqual({ outcome: "rejected", first: false });
    // A dashboard decision carries no channel.
    const dash = await offered("A");
    await withOrg(app, ten.A.org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten.A.org, userId: ten.A.user },
        dash.action,
        { decision: "approve", snapshotHash: dash.hash },
        new Date(),
      ),
    );
    const [e] = await pgx.admin
      .select()
      .from(actionEvents)
      .where(
        sql`${actionEvents.actionId} = ${dash.action} and ${actionEvents.toStatus} = 'AUTHORIZED'`,
      );
    expect(e?.data).toEqual({});
    // ...and the prompt of an action decided there answers not_pending and is used up.
    expect(await press("A", dash.prompt, "reject")).toEqual({
      outcome: "not_pending",
      first: true,
    });
    expect(await press("A", dash.prompt, "reject")).toEqual({
      outcome: "not_pending",
      first: false,
    });
    expect(await approvalsOf(dash.action)).toHaveLength(1);
  });

  it("two presses at the same time give exactly one decision", async () => {
    for (let i = 0; i < 3; i++) {
      const o = await offered("A");
      const both = await Promise.all([
        press("A", o.prompt, "approve"),
        press("A", o.prompt, "reject"),
      ]);
      expect(both.filter((b) => b.first)).toHaveLength(1);
      const first = both.find((b) => b.first);
      expect(both.every((b) => b.outcome === first?.outcome)).toBe(true);
      expect(await approvalsOf(o.action)).toHaveLength(1);
      expect(await state(o.action)).toBe(first?.outcome === "approved" ? "AUTHORIZED" : "REJECTED");
    }
  });

  it("an action that ended or changed is never approved by a press: cancelled, expired, another hash", async () => {
    const cancelled = await offered("A");
    await withOrg(app, ten.A.org, (tx) =>
      cancelAction(tx, { orgId: ten.A.org, userId: ten.A.user }, cancelled.action, new Date()),
    );
    expect(await press("A", cancelled.prompt, "approve")).toEqual({
      outcome: "not_pending",
      first: true,
    });

    const late = await offered("A", { expiresInMs: 2000 });
    await new Promise((r) => setTimeout(r, 2100));
    expect(await press("A", late.prompt, "approve")).toEqual({
      outcome: "action_expired",
      first: true,
    });
    expect(await state(late.action)).toBe("EXPIRED");
    expect(await press("A", late.prompt, "approve")).toEqual({
      outcome: "action_expired",
      first: false,
    });

    // A prompt that holds another hash than the pending action's (it cannot be made through
    // offer_chat_approval; written here by the owner): the stored hash decides, so nothing is.
    const changed = await propose("A");
    await pgx.admin.execute(
      sql`delete from chat_deliveries where prompt_id in (select id from approval_prompts where action_id = ${changed}::uuid)`,
    );
    await pgx.admin.execute(sql`delete from approval_prompts where action_id = ${changed}::uuid`);
    const [stale] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into approval_prompts (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at)
          values (gen_random_uuid(), ${ten.A.org}::uuid, ${changed}::uuid, ${identity.A}::uuid, 'telegram', ${hex("older")}, true, now(), now() + interval '1 hour')
          returning id`,
    );
    expect(await press("A", stale?.id ?? "", "approve")).toEqual({
      outcome: "snapshot_mismatch",
      first: true,
    });
    expect(await state(changed)).toBe("PENDING");
    for (const a of [cancelled.action, late.action, changed])
      expect(await approvalsOf(a)).toEqual([]);
  });

  it("only the prompt's own live identity resolves it; anyone else learns nothing and is counted once per org and hour", async () => {
    const o = await offered("A");
    const plain = (await prompts(await propose("A")))[0]?.id ?? "";
    const before = await refusals("A");
    // B's account, an unlinked account, the right account on another provider, a prompt without
    // buttons, an unknown prompt.
    expect(await resolve(o.prompt, account.B)).toBeNull();
    expect(await resolve(o.prompt, "999999")).toBeNull();
    expect(await resolve(o.prompt, account.A, "slack")).toBeNull();
    expect(await resolve(plain, account.A)).toBeNull();
    expect(await resolve(crypto.randomUUID(), account.A)).toBeNull();
    const after = await refusals("A");
    expect((after?.n ?? 0) - (before?.n ?? 0)).toBe(4);
    expect(await refusals("B")).toEqual({ n: 0, r: 0 });
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from chat_press_refusals where org_id = ${ten.A.org}::uuid`,
      ),
    ).toHaveLength(1);
    // B's own prompt resolves for B's account only.
    const b = await offered("B");
    expect(await resolve(b.prompt, account.B)).toMatchObject({
      orgId: ten.B.org,
      userId: ten.B.user,
    });
    expect(await resolve(b.prompt, account.A)).toBeNull();
    // Inside the wrong org, or as another user of the right org, a press decides nothing and
    // leaves the prompt open; a prompt without buttons is like an unknown one (ADR-013 §2.4).
    expect(await press("B", o.prompt, "approve", ten.B.user)).toEqual({
      outcome: "identity_not_live",
      first: true,
    });
    expect(await press("A", o.prompt, "approve", ten.A.second)).toEqual({
      outcome: "identity_not_live",
      first: true,
    });
    expect(await press("A", plain, "approve")).toEqual({
      outcome: "identity_not_live",
      first: true,
    });
    expect(await state(o.action)).toBe("PENDING");
    expect((await prompts(o.action))[0]?.usedAt).toBeNull();
    expect(await press("A", o.prompt, "approve")).toEqual({ outcome: "approved", first: true });
  });

  it("what the org is NOW decides: a revoked identity, a locked account, chat turned off, a lowered ceiling refuse and leave the prompt open", async () => {
    const o = await offered("A", { micros: "500" });
    await settings("A", true, [499n, "USD"]);
    expect(await press("A", o.prompt, "approve")).toEqual({
      outcome: "above_ceiling",
      first: true,
    });
    await settings("A", true, [1_000_000n, "EUR"]);
    expect(await press("A", o.prompt, "approve")).toEqual({
      outcome: "above_ceiling",
      first: true,
    });
    await settings("A", false);
    expect(await press("A", o.prompt, "approve")).toEqual({ outcome: "chat_off", first: true });
    await settings("A", true, [500n, "USD"]);
    await pgx.admin.execute(sql`select * from lock_account(${ten.A.org}::uuid, 'ops', 'test')`);
    expect(await press("A", o.prompt, "approve")).toEqual({
      outcome: "account_locked",
      first: true,
    });
    // B is not locked and not bounded by A's ceiling.
    const b = await offered("B", { micros: "999999" });
    expect(await press("B", b.prompt, "approve")).toEqual({ outcome: "approved", first: true });
    await pgx.admin.execute(
      sql`select * from unlock_account(${ten.A.org}::uuid, 'ops', 'cleared')`,
    );
    expect(await state(o.action)).toBe("PENDING");
    expect(await approvalsOf(o.action)).toEqual([]);
    expect((await prompts(o.action))[0]?.usedAt).toBeNull();

    // A revoked identity neither resolves nor decides; a new link of the same account does not
    // inherit the old prompt.
    const gone = await link("A", ten.A.second, "7010");
    const two = await propose("A", { chatButtons: true, micros: "500" });
    const theirs = (await prompts(two)).find((p) => p.identityId === gone)?.id ?? "";
    expect(await resolve(theirs, "7010")).toMatchObject({ userId: ten.A.second });
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.second, identityId: gone }),
    );
    expect(await resolve(theirs, "7010")).toBeNull();
    expect(await press("A", theirs, "approve", ten.A.second)).toEqual({
      outcome: "identity_not_live",
      first: true,
    });
    await link("A", ten.A.second, "7010");
    expect(await resolve(theirs, "7010")).toBeNull();
    expect(await state(two)).toBe("PENDING");
    // With everything in order again the first prompt still works.
    expect(await press("A", o.prompt, "reject")).toEqual({ outcome: "rejected", first: true });
  });

  it("tenants read their own prompts only and write none; deliveries and counters are not theirs to read; a prompt changes once", async () => {
    const o = await offered("A");
    await offered("B");
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ org_id: string }>(tx, sql`select distinct org_id from approval_prompts`),
      );
      expect(seen).toEqual([{ org_id: ten[k].org }]);
    }
    const asA = (q: ReturnType<typeof sql>) => withOrg(app, ten.A.org, (tx) => tx.execute(q));
    await expectDbError(
      asA(sql`update approval_prompts set used_at = now(), outcome = 'approved'`),
      /permission denied/,
    );
    await expectDbError(asA(sql`delete from approval_prompts`), /permission denied/);
    await expectDbError(asA(sql`select 1 from chat_deliveries`), /permission denied/);
    await expectDbError(asA(sql`select 1 from chat_press_refusals`), /permission denied/);
    await expectDbError(
      asA(sql`select chat_estimate_within_ceiling(${ten.B.org}::uuid, ${o.action}::uuid)`),
      /permission denied/,
    );
    // Even the owner cannot rewrite a prompt, reopen it or make one that is born used.
    await expectDbError(
      pgx.admin.execute(
        sql`update approval_prompts set snapshot_hash = ${hex("x")}, used_at = now(), outcome = 'approved' where id = ${o.prompt}::uuid`,
      ),
      /only becomes used, once/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`update approval_prompts set with_buttons = false where id = ${o.prompt}::uuid`,
      ),
      /only becomes used, once/,
    );
    expect(await press("A", o.prompt, "approve")).toEqual({ outcome: "approved", first: true });
    await expectDbError(
      pgx.admin.execute(
        sql`update approval_prompts set outcome = 'rejected' where id = ${o.prompt}::uuid`,
      ),
      /only becomes used, once/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`insert into approval_prompts (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at)
            values (gen_random_uuid(), ${ten.A.org}::uuid, ${o.action}::uuid, ${identity.B}::uuid, 'telegram', ${o.hash}, true, now(), now() + interval '1 hour')`,
      ),
      /identity_id/,
    );
    // The other tenant, holding the id: it reads nothing of a used prompt and ends no open one.
    const asB = (q: ReturnType<typeof sql>) =>
      withOrg(app, ten.B.org, (tx) => queryRows<Record<string, unknown>>(tx, q));
    expect(
      await asB(
        sql`select state, action_id, snapshot_hash, outcome from begin_chat_press(${o.prompt}::uuid, ${ten.B.user}::uuid)`,
      ),
    ).toEqual([{ state: "not_found", action_id: null, snapshot_hash: null, outcome: null }]);
    const open = await offered("A");
    await expectDbError(
      asB(sql`select finish_chat_press(${open.prompt}::uuid, 'rejected')`),
      /no open prompt/,
    );
    expect(await press("A", open.prompt, "approve")).toEqual({ outcome: "approved", first: true });
    // No prompt is born used, even from the owner.
    const born = await propose("A");
    await pgx.admin.execute(
      sql`delete from chat_deliveries where prompt_id in (select id from approval_prompts where action_id = ${born}::uuid)`,
    );
    await pgx.admin.execute(sql`delete from approval_prompts where action_id = ${born}::uuid`);
    await expectDbError(
      pgx.admin.execute(
        sql`insert into approval_prompts (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at, used_at, outcome)
            values (gen_random_uuid(), ${ten.A.org}::uuid, ${born}::uuid, ${identity.A}::uuid, 'telegram', ${o.hash}, true, now(), now() + interval '1 hour', now(), 'approved')`,
      ),
      /born unused/,
    );
  });
});
