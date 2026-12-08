// REAL POSTGRES: the queue of chat deliveries (migration 0078; f2 spec §5 and §8 test 5; hard
// rule 5) under role levyrail_app. Two tenants, two users each. The provider is never called
// here: the test plays the worker (claim, then finish with a verdict of classifyDelivery).
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ClaimedChatDelivery,
  type Db,
  cancelAction,
  chatDeliveries,
  claimChatDeliveries,
  confirmChatIdentity,
  confirmEmailCheck,
  finishChatDelivery,
  listChatDeliveries,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  startEmailCheck,
  users,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
type Destination = Parameters<typeof writeNotificationSettings>[1]["destinations"][number];
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;

describePg("the queue of chat deliveries (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant & { second: string }>;
  const account = { A: "7001", B: "8001" } as const;
  let n = 0;

  const link = async (k: K, userId: string, externalId: string) => {
    const c = hex(`code:${String(++n)}`);
    await withOrg(app, ten[k].org, (tx) =>
      startChatLink(tx, { userId, provider: "telegram", codeHmac: c, ttlSeconds: 600 }),
    );
    await redeemChatLinkCode(app, {
      provider: "telegram",
      externalId,
      destination: externalId,
      destinationLabel: `@h${externalId}`,
      codeHmac: c,
    });
    const mine = await withOrg(app, ten[k].org, (tx) => listChatIdentities(tx, { userId }));
    const identityId = mine.find((i) => i.state === "pending")?.id ?? "";
    expect(
      await withOrg(app, ten[k].org, (tx) => confirmChatIdentity(tx, { userId, identityId })),
    ).toBe("live");
    return identityId;
  };
  const settings = (k: K, chatEnabled: boolean, destinations: Destination[] = []) =>
    withOrg(app, ten[k].org, (tx) =>
      writeNotificationSettings(tx, {
        userId: ten[k].user,
        chatEnabled,
        chatCeiling: null,
        destinations,
      }),
    );
  const propose = (k: K, expiresInMs = HOUR) => {
    const now = new Date();
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `d-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + expiresInMs),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[0],
          chatButtons: true,
        },
        now,
      ),
    ).then((p) => p.actionId);
  };
  const claim = (limit = 100) => claimChatDeliveries(app, limit);
  const of = (claimed: ClaimedChatDelivery[], actionId: string) =>
    claimed.filter((c) => c.actionId === actionId);
  /** The delivery rows of an action's prompts, as the owner sees them. */
  const rows = (actionId: string) =>
    queryRows<{
      id: string;
      status: string;
      attempt: number;
      reason: string | null;
      ref: string | null;
      claimed: boolean;
      finished: boolean;
      wait: number;
    }>(
      pgx.admin,
      sql`select d.id, d.status, d.attempt, d.failure_reason as reason, d.provider_message_id as ref,
                 d.claimed_at is not null as claimed, d.finished_at is not null as finished,
                 round(extract(epoch from d.next_attempt_at - clock_timestamp()))::int as wait
            from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
           where p.action_id = ${actionId}::uuid order by d.destination`,
    );
  const finish = (
    c: ClaimedChatDelivery,
    verdict: Parameters<typeof finishChatDelivery>[1]["verdict"],
  ) => finishChatDelivery(app, { deliveryId: c.deliveryId, attempt: c.attempt, verdict });
  /** Makes a `retry` row due now (the owner moves only its time; the guard allows that). */
  const due = (id: string) =>
    pgx.admin.execute(
      sql`update chat_deliveries set next_attempt_at = clock_timestamp() where id = ${id}::uuid`,
    );
  /** An alert delivery as F2-c3 will write it: no prompt, one hour to live. */
  const alert = async (k: K, kind: string, channel: string, destination: string) => {
    const [r] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into chat_deliveries (id, org_id, kind, channel, destination, source_id, status, attempt, created_at, expires_at, next_attempt_at)
          values (gen_random_uuid(), ${ten[k].org}::uuid, ${kind}, ${channel}, ${destination}, gen_random_uuid(), 'pending', 0, now(), now() + interval '1 hour', now())
          returning id`,
    );
    return r?.id ?? "";
  };
  const one = async (id: string) =>
    (
      await queryRows<{ status: string; reason: string | null }>(
        pgx.admin,
        sql`select status, failure_reason as reason from chat_deliveries where id = ${id}::uuid`,
      )
    )[0];

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await delegatedTenant(pgx, `Cd${k}`, 1_000_000_000n);
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: t.org, displayName: "Second" })
        .returning();
      ten[k] = { ...t, second: u?.id ?? "" };
      await link(k, t.user, account[k]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(async () => {
    for (const k of ["A", "B"] as const) await settings(k, true);
    // Whatever an earlier case left due is taken out of the way.
    while ((await claim()).length > 0);
  });

  it("a claim is the record of the attempt: the row is unknown before any call, is never claimed twice, and is finished once", async () => {
    const a = await propose("A");
    const b = await propose("B");
    expect(await rows(a)).toMatchObject([{ status: "pending", attempt: 0, claimed: false }]);

    const claimed = await claim();
    expect(of(claimed, a)).toEqual([
      {
        deliveryId: (await rows(a))[0]?.id,
        orgId: ten.A.org,
        kind: "approval_pending",
        channel: "telegram",
        destination: account.A,
        sourceId: expect.any(String) as string,
        promptId: expect.any(String) as string,
        actionId: a,
        withButtons: true,
        attempt: 1,
      },
    ]);
    expect(of(claimed, a)[0]?.sourceId).toBe(of(claimed, a)[0]?.promptId);
    expect(of(claimed, b).map((c) => [c.orgId, c.destination])).toEqual([[ten.B.org, account.B]]);
    // Before the worker has called anyone: unknown, on record.
    expect(await rows(a)).toMatchObject([
      {
        status: "unknown",
        attempt: 1,
        reason: "no_answer_recorded",
        claimed: true,
        finished: false,
      },
    ]);
    // A worker that died here: nothing claims the row again, now or later.
    expect(await claim()).toEqual([]);
    const [ca] = of(claimed, a);
    const [cb] = of(claimed, b);
    if (ca === undefined || cb === undefined) throw new Error("not claimed");

    expect(await finish(ca, { result: "sent", reason: "ok", messageRef: "4242" })).toBe("recorded");
    expect(await rows(a)).toMatchObject([
      { status: "sent", attempt: 1, reason: null, ref: "4242", finished: true },
    ]);
    // A second finish, of any verdict, changes nothing.
    expect(await finish(ca, { result: "failed", reason: "refused" })).toBe("stale");
    expect(await finish(ca, { result: "retry", reason: "rate_limited" })).toBe("stale");
    expect(await rows(a)).toMatchObject([{ status: "sent", ref: "4242" }]);
    // B's row was never finished: it stays unknown and is not sent again.
    expect(await claim()).toEqual([]);
    expect(await rows(b)).toMatchObject([{ status: "unknown", reason: "no_answer_recorded" }]);
    // Another attempt number is not this claim.
    expect(
      await finishChatDelivery(app, {
        deliveryId: cb.deliveryId,
        attempt: 2,
        verdict: { result: "sent", reason: "ok", messageRef: "1" },
      }),
    ).toBe("stale");
    expect(await rows(b)).toMatchObject([{ status: "unknown", finished: false }]);
  });

  it("two workers claiming at once take each delivery exactly once", async () => {
    const made = [await propose("A"), await propose("A"), await propose("B"), await propose("B")];
    // The limit is the most one claim takes.
    made.push(await propose("A"), await propose("B"));
    const single = [...(await claim(1)), ...(await claim(1))];
    expect(single).toHaveLength(2);
    const [x, y] = await Promise.all([claim(3), claim(3)]);
    const ids = [...single, ...x, ...y, ...(await claim())].map((c) => c.deliveryId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(made.length);
    for (const a of made) expect(await rows(a)).toMatchObject([{ status: "unknown", attempt: 1 }]);
  });

  it("a timeout is unknown and final; a refusal is failed and final; neither is ever claimed again", async () => {
    const u = await propose("A");
    const f = await propose("A");
    const claimed = await claim();
    const [cu] = of(claimed, u);
    const [cf] = of(claimed, f);
    if (cu === undefined || cf === undefined) throw new Error("not claimed");
    expect(await finish(cu, { result: "unknown", reason: "no_answer" })).toBe("recorded");
    expect(await finish(cf, { result: "failed", reason: "refused" })).toBe("recorded");
    expect(await rows(u)).toMatchObject([
      { status: "unknown", reason: "no_answer", finished: true },
    ]);
    expect(await rows(f)).toMatchObject([{ status: "failed", reason: "refused", finished: true }]);
    expect(await claim()).toEqual([]);
    // A finished unknown is not a claimed row: no late answer rewrites it.
    expect(await finish(cu, { result: "sent", reason: "ok", messageRef: "77" })).toBe("stale");
    expect(await rows(u)).toMatchObject([{ status: "unknown", reason: "no_answer", ref: null }]);
    // Not even the owner reopens them or sends a claimed row back to the queue.
    for (const a of [u, f])
      await expectDbError(
        pgx.admin.execute(
          sql`update chat_deliveries set status = 'pending', finished_at = null, next_attempt_at = now()
               where prompt_id in (select id from approval_prompts where action_id = ${a}::uuid)`,
        ),
        /finished delivery never changes/,
      );
    const open = await propose("A");
    await claim();
    await expectDbError(
      pgx.admin.execute(
        sql`update chat_deliveries set status = 'pending'
             where prompt_id in (select id from approval_prompts where action_id = ${open}::uuid)`,
      ),
      /never becomes pending again/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`update chat_deliveries set attempt = 0
             where prompt_id in (select id from approval_prompts where action_id = ${open}::uuid)`,
      ),
      /counted by its claim/,
    );
    await expectDbError(
      pgx.admin.execute(
        sql`update chat_deliveries set destination = '9999'
             where prompt_id in (select id from approval_prompts where action_id = ${open}::uuid)`,
      ),
      /never changes/,
    );
  });

  it("only retry makes a row due again: with back-off, not before its time, five attempts at most and never past the offer", async () => {
    const a = await propose("A", 6 * HOUR);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const [c] = of(await claim(), a);
      if (c === undefined) throw new Error(`attempt ${String(attempt)} not claimed`);
      expect(c.attempt).toBe(attempt);
      expect(await finish(c, { result: "retry", reason: "not_connected" })).toBe("recorded");
      const [r] = await rows(a);
      if (attempt < 5) {
        expect(r).toMatchObject({
          status: "retry",
          attempt,
          reason: "not_connected",
          finished: false,
        });
        waits.push(r?.wait ?? -1);
        // Not due yet: nobody takes it.
        expect(of(await claim(), a)).toEqual([]);
        await due(c.deliveryId);
      } else {
        expect(r).toMatchObject({
          status: "failed",
          attempt: 5,
          reason: "retries_exhausted",
          finished: true,
        });
      }
    }
    expect(waits).toEqual([30, 120, 480, 1920]);
    expect(of(await claim(), a)).toEqual([]);

    // The provider's own retry-after wins when it is longer than the back-off...
    const slow = await propose("A", 6 * HOUR);
    const [cs] = of(await claim(), slow);
    if (cs === undefined) throw new Error("not claimed");
    await finish(cs, { result: "retry", reason: "rate_limited", retryAfterSeconds: 900 });
    expect(await rows(slow)).toMatchObject([{ status: "retry", wait: 900 }]);
    // ...and not when it is shorter.
    const quick = await propose("A", 6 * HOUR);
    const [cq] = of(await claim(), quick);
    if (cq === undefined) throw new Error("not claimed");
    await finish(cq, { result: "retry", reason: "rate_limited", retryAfterSeconds: 1 });
    expect(await rows(quick)).toMatchObject([{ status: "retry", wait: 30 }]);
    // A next time at or past the end of the offer is no retry at all.
    const short = await propose("A", HOUR);
    const [ch] = of(await claim(), short);
    if (ch === undefined) throw new Error("not claimed");
    await finish(ch, { result: "retry", reason: "rate_limited", retryAfterSeconds: 2 * 3600 });
    expect(await rows(short)).toMatchObject([
      { status: "failed", reason: "retries_exhausted", finished: true },
    ]);
  });

  it("a malformed verdict is refused and leaves the claimed row as it was", async () => {
    const a = await propose("A");
    const [c] = of(await claim(), a);
    if (c === undefined) throw new Error("not claimed");
    const raw = (result: string, reason: string, ref: string | null, after: number | null) =>
      app.execute(
        sql`select finish_chat_delivery(${c.deliveryId}::uuid, 1, ${result}, ${reason}, ${ref}::text, ${after}::integer)`,
      );
    await expectDbError(raw("sent", "ok", null, null), /malformed result/);
    await expectDbError(raw("failed", "refused", "4242", null), /malformed result/);
    await expectDbError(raw("delivered", "ok", null, null), /malformed result/);
    await expectDbError(raw("failed", "Chat not found: 7001", null, null), /malformed result/);
    await expectDbError(raw("sent", "ok", "has space", null), /malformed result/);
    await expectDbError(raw("unknown", "no_answer", null, 5), /malformed result/);
    await expectDbError(raw("retry", "rate_limited", null, -1), /malformed result/);
    await expectDbError(app.execute(sql`select * from claim_chat_deliveries(0)`), /limit 1 to 100/);
    await expectDbError(
      app.execute(sql`select * from claim_chat_deliveries(101)`),
      /limit 1 to 100/,
    );
    expect(await rows(a)).toMatchObject([{ status: "unknown", reason: "no_answer_recorded" }]);
  });

  it("what the org is when the row is claimed decides: expired, locked, chat off, no longer pending, identity gone are closed and never sent", async () => {
    const second = await link("A", ten.A.second, "7002");
    const cancelled = await propose("A");
    const gone = await propose("A");
    const b = await propose("B");
    while ((await claim()).length > 0);
    // (the three above were claimed by the drain: the cases below are new rows)

    const late = await propose("A", 2000);
    await new Promise((r) => setTimeout(r, 2100));
    expect(of(await claim(), late)).toEqual([]);
    expect((await rows(late)).map((r) => [r.status, r.reason, r.attempt, r.finished])).toEqual([
      ["failed", "expired", 0, true],
      ["failed", "expired", 0, true],
    ]);

    const off = await propose("A");
    const stillOn = await propose("B");
    await settings("A", false);
    const afterOff = await claim();
    expect(of(afterOff, off)).toEqual([]);
    expect(of(afterOff, stillOn)).toHaveLength(1);
    expect((await rows(off)).map((r) => [r.status, r.reason])).toEqual([
      ["failed", "chat_off"],
      ["failed", "chat_off"],
    ]);
    await settings("A", true);
    // Turning chat on again does not revive them.
    expect(of(await claim(), off)).toEqual([]);

    const locked = await propose("A");
    const free = await propose("B");
    await pgx.admin.execute(sql`select * from lock_account(${ten.A.org}::uuid, 'ops', 'test')`);
    const afterLock = await claim();
    await pgx.admin.execute(
      sql`select * from unlock_account(${ten.A.org}::uuid, 'ops', 'cleared')`,
    );
    expect(of(afterLock, locked)).toEqual([]);
    expect(of(afterLock, free)).toHaveLength(1);
    expect((await rows(locked)).map((r) => r.reason)).toEqual(["account_locked", "account_locked"]);

    const ended = await propose("A");
    await withOrg(app, ten.A.org, (tx) =>
      cancelAction(tx, { orgId: ten.A.org, userId: ten.A.user }, ended, new Date()),
    );
    expect(of(await claim(), ended)).toEqual([]);
    expect((await rows(ended)).map((r) => [r.status, r.reason])).toEqual([
      ["failed", "not_pending"],
      ["failed", "not_pending"],
    ]);

    // One of the two identities is revoked between the proposal and the claim: only the other
    // chat is sent to.
    const split = await propose("A");
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        revokeChatIdentity(tx, { userId: ten.A.second, identityId: second }),
      ),
    ).toBe("revoked");
    expect(of(await claim(), split).map((c) => c.destination)).toEqual([account.A]);
    expect((await rows(split)).map((r) => [r.status, r.reason])).toEqual([
      ["unknown", "no_answer_recorded"],
      ["failed", "destination_gone"],
    ]);
    expect([cancelled, gone, b]).toHaveLength(3);
  });

  it("an alert is sent only to a destination the org still lists, enabled, for that event; e-mail does not depend on the chat switch", async () => {
    const hash = hex("mail-token");
    await withOrg(app, ten.A.org, (tx) =>
      startEmailCheck(tx, {
        userId: ten.A.user,
        email: "ops@a.example",
        tokenHash: hash,
        ttlSeconds: 600,
      }),
    );
    expect(await withOrg(app, ten.A.org, (tx) => confirmEmailCheck(tx, { tokenHash: hash }))).toBe(
      "verified",
    );
    const tg = (events: Destination["events"], enabled = true): Destination => ({
      channel: "telegram",
      destination: account.A,
      events,
      enabled,
    });
    const mail: Destination = {
      channel: "email",
      destination: "ops@a.example",
      events: ["anomaly_alert"],
      enabled: true,
    };
    const claimedIds = async () => (await claim()).map((c) => c.deliveryId);

    await settings("A", true, [tg(["anomaly_alert"]), mail]);
    const listed = await alert("A", "anomaly_alert", "telegram", account.A);
    const otherEvent = await alert("A", "kill_switch_on", "telegram", account.A);
    const notListed = await alert("A", "anomaly_alert", "telegram", "7999");
    // B lists nothing: the same destination text under B's org is not B's destination.
    const foreign = await alert("B", "anomaly_alert", "telegram", account.A);
    const first = await claim();
    expect(first.filter((c) => c.deliveryId === listed)).toEqual([
      {
        deliveryId: listed,
        orgId: ten.A.org,
        kind: "anomaly_alert",
        channel: "telegram",
        destination: account.A,
        sourceId: expect.any(String) as string,
        promptId: null,
        actionId: null,
        withButtons: null,
        attempt: 1,
      },
    ]);
    expect(first.map((c) => c.deliveryId)).toEqual([listed]);
    for (const id of [otherEvent, notListed, foreign])
      expect(await one(id)).toEqual({ status: "failed", reason: "destination_gone" });

    await settings("A", true, [tg(["anomaly_alert"], false), mail]);
    const disabled = await alert("A", "anomaly_alert", "telegram", account.A);
    expect(await claimedIds()).toEqual([]);
    expect(await one(disabled)).toEqual({ status: "failed", reason: "destination_gone" });

    // Chat off: the Telegram alert is closed, the e-mail one still goes.
    await settings("A", false, [tg(["anomaly_alert"]), mail]);
    const chat = await alert("A", "anomaly_alert", "telegram", account.A);
    const email = await alert("A", "anomaly_alert", "email", "ops@a.example");
    expect(await claimedIds()).toEqual([email]);
    expect(await one(chat)).toEqual({ status: "failed", reason: "chat_off" });
    await settings("A", true);
  });

  it("the dashboard reads the deliveries of its own org's action, without the destination; the functions are the only way in", async () => {
    const a = await propose("A");
    const b = await propose("B");
    const [c] = of(await claim(), a);
    if (c === undefined) throw new Error("not claimed");
    await finish(c, { result: "unknown", reason: "no_answer" });
    const seen = await withOrg(app, ten.A.org, (tx) => listChatDeliveries(tx, { actionId: a }));
    expect(seen).toEqual([
      {
        channel: "telegram",
        status: "unknown",
        attempt: 1,
        finishedAt: expect.any(Date) as Date,
        reason: "no_answer",
      },
    ]);
    expect(await withOrg(app, ten.A.org, (tx) => listChatDeliveries(tx, { actionId: b }))).toEqual(
      [],
    );
    expect(await withOrg(app, ten.B.org, (tx) => listChatDeliveries(tx, { actionId: a }))).toEqual(
      [],
    );
    expect(
      await withOrg(app, ten.B.org, (tx) => listChatDeliveries(tx, { actionId: b })),
    ).toHaveLength(1);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.execute(sql`update chat_deliveries set status = 'sent'`)),
      /permission denied/,
    );
    expect(await pgx.admin.select().from(chatDeliveries)).not.toHaveLength(0);
  });
});
