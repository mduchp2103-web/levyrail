// REAL POSTGRES: migration 0103 (F2-c3, f2 spec §4): a sent approval prompt gets one edit when
// its action is no longer pending, written in the transaction that ends the wait, and the
// worker's queue of those edits. Every case makes its own tenants A and B, each with a live
// Telegram chat and chat delivery on.
import { randomUUID } from "node:crypto";
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type ChatDeliveryVerdict,
  type Db,
  actions,
  approvalPrompts,
  cancelAction,
  claimChatDeliveries,
  claimChatPromptEdits,
  confirmChatIdentity,
  decideApproval,
  decideByChatPress,
  finishChatDelivery,
  finishChatPromptEdit,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  revokeChatIdentity,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const KS = ["A", "B"] as const;
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;
interface Edit {
  id: string;
  org_id: string;
  action_id: string;
  status: string;
  attempt: number;
  failure_reason: string | null;
  finished: boolean;
  due_in: number;
}

describePg("a sent prompt is edited once its action is decided (0103, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let admin: Db;
  let ten = {} as Record<K, DelegatedTenant & { chat: string; identity: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ({ app, admin } = pgx);
  });
  afterAll(async () => {
    await pgx.close();
  });
  const chatEnabled = (k: K, on: boolean) =>
    withOrg(app, ten[k].org, (tx) =>
      writeNotificationSettings(tx, {
        userId: ten[k].user,
        chatEnabled: on,
        chatCeiling: null,
        destinations: [],
      }),
    );
  beforeEach(async () => {
    const tag = String(++n);
    const made = {} as typeof ten;
    for (const k of KS) {
      const t = await delegatedTenant(pgx, `Pe${k}${tag}`, 1_000_000n);
      const chat = `${k === "A" ? "7" : "8"}${tag.padStart(4, "0")}`;
      const codeHmac = hex(`code:${k}:${tag}`);
      await withOrg(app, t.org, (tx) =>
        startChatLink(tx, { userId: t.user, provider: "telegram", codeHmac, ttlSeconds: 600 }),
      );
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId: chat,
        destination: chat,
        destinationLabel: `@h${chat}`,
        codeHmac,
      });
      const [i] = await withOrg(app, t.org, (tx) => listChatIdentities(tx, { userId: t.user }));
      const identity = i?.id ?? "";
      expect(
        await withOrg(app, t.org, (tx) =>
          confirmChatIdentity(tx, { userId: t.user, identityId: identity }),
        ),
      ).toBe("live");
      made[k] = { ...t, chat, identity };
    }
    ten = made;
    for (const k of KS) await chatEnabled(k, true);
    // Whatever the set-up queued (a notice of the link) is out of the way.
    await deliver("", { result: "failed", reason: "not_under_test" });
  });

  /** A pending http.request of tenant k, offered in chat with buttons. */
  const propose = (k: K) => {
    const now = new Date();
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `pe-${String(n)}-${randomUUID()}`,
          type: "http.request",
          payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Order" },
          estimate: { amount_micros: "1000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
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
  const sent = (ref: string): ChatDeliveryVerdict => ({
    result: "sent",
    reason: "ok",
    messageRef: ref,
  });
  /** Claims what is due; the prompt of `action` ends as `verdict`, everything else as failed. */
  async function deliver(action: string, verdict: ChatDeliveryVerdict, finish = true) {
    const claimed = await claimChatDeliveries(app, 100);
    for (const d of claimed) {
      if (d.actionId === action && !finish) continue;
      await finishChatDelivery(app, {
        deliveryId: d.deliveryId,
        attempt: d.attempt,
        verdict: d.actionId === action ? verdict : { result: "failed", reason: "not_under_test" },
      });
    }
    return claimed.find((d) => d.actionId === action);
  }
  /** A pending action of tenant k whose prompt was sent as message `ref`. */
  const prompted = async (k: K, ref: string) => {
    const action = await propose(k);
    await deliver(action, sent(ref));
    return action;
  };
  const approve = (k: K, action: string, decision: "approve" | "reject" = "approve") =>
    withOrg(app, ten[k].org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        action,
        { decision, snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
  const edits = (k: K) =>
    queryRows<Edit>(
      admin,
      sql`select id, org_id, action_id, status, attempt, failure_reason,
                 finished_at is not null as finished,
                 round(extract(epoch from next_attempt_at - clock_timestamp()))::int as due_in
            from chat_prompt_edits where org_id = ${ten[k].org}::uuid order by created_at, id`,
    );
  const claim = async (k: K) =>
    (await claimChatPromptEdits(app, 100)).filter((e) => e.orgId === ten[k].org);
  /** Makes the lease of every edit run out. */
  const lapse = () =>
    admin.execute(sql`update chat_prompt_edits set next_attempt_at = clock_timestamp()
                       where status = 'pending'`);

  it("a decision queues one edit per sent prompt of that action, in that org; the worker gets it once and finishes it once", async () => {
    const a = await prompted("A", "m-a");
    const unsent = await propose("A");
    await deliver(unsent, { result: "unknown", reason: "timeout" });
    await prompted("B", "m-b");
    expect([await edits("A"), await edits("B")]).toEqual([[], []]);

    await approve("A", a);
    await approve("A", unsent);
    const [e] = await edits("A");
    expect(await edits("A")).toEqual([
      {
        id: e?.id,
        org_id: ten.A.org,
        action_id: a,
        status: "pending",
        attempt: 0,
        failure_reason: null,
        finished: false,
        due_in: 0,
      },
    ]);
    // B's action is still pending: nothing to edit there.
    expect(await edits("B")).toEqual([]);

    expect(await claim("A")).toEqual([
      {
        editId: e?.id,
        orgId: ten.A.org,
        channel: "telegram",
        destination: ten.A.chat,
        providerMessageId: "m-a",
        actionId: a,
        attempt: 1,
      },
    ]);
    // Leased: not handed out again now.
    expect(await claim("A")).toEqual([]);
    expect(await claim("B")).toEqual([]);
    expect((await edits("A"))[0]).toMatchObject({ status: "pending", attempt: 1, due_in: 120 });

    const done = {
      editId: e?.id ?? "",
      attempt: 1,
      verdict: { result: "done", reason: "ok" },
    } as const;
    expect(await finishChatPromptEdit(app, { ...done, attempt: 2 })).toBe("stale");
    expect(await finishChatPromptEdit(app, done)).toBe("recorded");
    expect(await finishChatPromptEdit(app, done)).toBe("stale");
    expect((await edits("A"))[0]).toMatchObject({ status: "done", attempt: 1, finished: true });
    await lapse();
    expect(await claim("A")).toEqual([]);
  });

  it("every way out of PENDING queues the edit: a rejection by button, a cancel; B decides its own", async () => {
    const pressed = await prompted("A", "m-pressed");
    const cancelled = await prompted("A", "m-cancelled");
    const b = await prompted("B", "m-b");
    const [p] = await admin
      .select()
      .from(approvalPrompts)
      .where(sql`${approvalPrompts.actionId} = ${pressed}`);
    await withOrg(app, ten.A.org, (tx) =>
      decideByChatPress(tx, {
        promptId: p?.id ?? "",
        userId: ten.A.user,
        decision: "reject",
        channel: "telegram",
        now: new Date(),
      }),
    );
    await withOrg(app, ten.A.org, (tx) =>
      cancelAction(tx, { orgId: ten.A.org, agentId: ten.A.agent }, cancelled, new Date()),
    );
    await approve("B", b, "reject");
    expect((await edits("A")).map((e) => e.action_id).sort()).toEqual([pressed, cancelled].sort());
    expect((await edits("B")).map((e) => e.action_id)).toEqual([b]);
    // A second change of the same action (nothing leaves PENDING twice) adds nothing.
    expect(await edits("A")).toHaveLength(2);
  });

  it("a message that turns out sent after the decision gets its edit when the worker writes `sent`; an unknown one never", async () => {
    const late = await propose("A");
    const claimedLate = await deliver(late, sent("unused"), false);
    await approve("A", late);
    // Claimed and not yet answered: there is no message to edit as far as anyone knows.
    expect(await edits("A")).toEqual([]);
    expect(
      await finishChatDelivery(app, {
        deliveryId: claimedLate?.deliveryId ?? "",
        attempt: 1,
        verdict: sent("m-late"),
      }),
    ).toBe("recorded");
    expect((await edits("A")).map((e) => [e.action_id, e.status, e.attempt])).toEqual([
      [late, "pending", 0],
    ]);

    const lost = await propose("A");
    const claimedLost = await deliver(lost, sent("unused"), false);
    await approve("A", lost);
    await finishChatDelivery(app, {
      deliveryId: claimedLost?.deliveryId ?? "",
      attempt: 1,
      verdict: { result: "unknown", reason: "timeout" },
    });
    expect(await edits("A")).toHaveLength(1);
    expect((await claim("A")).map((e) => e.providerMessageId)).toEqual(["m-late"]);
  });

  it("an unfinished edit comes back after its lease; retries back off, five attempts at most, none after 24 hours", async () => {
    const a = await prompted("A", "m-a");
    const old = await prompted("A", "m-old");
    await approve("A", a);
    const id = (await edits("A"))[0]?.id ?? "";
    const finish = (attempt: number, retryAfterSeconds?: number) =>
      finishChatPromptEdit(app, {
        editId: id,
        attempt,
        verdict: {
          result: "retry",
          reason: "rate_limited",
          ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        },
      });
    expect((await claim("A")).map((e) => e.attempt)).toEqual([1]);
    // The worker died: after the lease the same edit is attempt 2, and attempt 1 is stale.
    await lapse();
    expect((await claim("A")).map((e) => e.attempt)).toEqual([2]);
    expect(await finish(1)).toBe("stale");
    expect(await finish(2)).toBe("recorded");
    expect((await edits("A"))[0]).toMatchObject({ status: "pending", attempt: 2, due_in: 120 });
    await lapse();
    expect((await claim("A")).map((e) => e.attempt)).toEqual([3]);
    expect(await finish(3, 3600)).toBe("recorded");
    expect((await edits("A"))[0]).toMatchObject({ status: "pending", attempt: 3, due_in: 3600 });
    await lapse();
    expect((await claim("A")).map((e) => e.attempt)).toEqual([4]);
    await lapse();
    expect((await claim("A")).map((e) => e.attempt)).toEqual([5]);
    expect(await finish(5)).toBe("recorded");
    expect((await edits("A"))[0]).toMatchObject({
      status: "failed",
      failure_reason: "retries_exhausted",
      attempt: 5,
      finished: true,
    });

    // Five claims that nobody finished: the sixth closes the row instead of handing it out.
    const dead = await prompted("A", "m-dead");
    await approve("A", dead);
    for (const attempt of [1, 2, 3, 4, 5]) {
      expect((await claim("A")).map((e) => [e.actionId, e.attempt])).toEqual([[dead, attempt]]);
      await lapse();
    }
    expect(await claim("A")).toEqual([]);
    expect((await edits("A")).map((e) => [e.action_id, e.status, e.failure_reason])).toContainEqual(
      [dead, "failed", "retries_exhausted"],
    );

    // An edit made more than 24 hours ago (written by the owner; no runtime role can) is closed.
    await admin.execute(
      sql`insert into chat_prompt_edits (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
          select gen_random_uuid(), d.org_id, d.id, p.action_id, 'pending', 0,
                 clock_timestamp(), clock_timestamp() - interval '24 hours 1 second'
            from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
           where p.action_id = ${old}::uuid`,
    );
    expect(await claim("A")).toEqual([]);
    expect((await edits("A")).map((e) => [e.action_id, e.status, e.failure_reason])).toContainEqual(
      [old, "failed", "expired"],
    );
    // One made just inside the 24 hours is tried, but a retry that would land past them is not kept.
    const late = await prompted("A", "m-late");
    await admin.execute(
      sql`insert into chat_prompt_edits (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
          select gen_random_uuid(), d.org_id, d.id, p.action_id, 'pending', 0,
                 clock_timestamp(), clock_timestamp() - interval '23 hours 59 minutes 50 seconds'
            from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
           where p.action_id = ${late}::uuid`,
    );
    const [l] = await claim("A");
    expect([l?.actionId, l?.attempt]).toEqual([late, 1]);
    expect(
      await finishChatPromptEdit(app, {
        editId: l?.editId ?? "",
        attempt: 1,
        verdict: { result: "retry", reason: "rate_limited" },
      }),
    ).toBe("recorded");
    expect((await edits("A")).map((e) => [e.action_id, e.status, e.failure_reason])).toContainEqual(
      [late, "failed", "retries_exhausted"],
    );
  });

  it("an edit that may no longer be made is closed with its reason: chat turned off, the chat unlinked, the org locked", async () => {
    const off = await prompted("A", "m-off");
    const b = await prompted("B", "m-b");
    await approve("A", off);
    await approve("B", b);
    await chatEnabled("A", false);
    await admin.execute(
      sql`select * from set_account_lock(${ten.B.org}::uuid, 'on', 'ops', 'test')`,
    );
    expect(await claimChatPromptEdits(app, 100)).toEqual([]);
    expect((await edits("A")).map((e) => [e.status, e.failure_reason, e.attempt])).toEqual([
      ["failed", "chat_off", 0],
    ]);
    expect((await edits("B")).map((e) => [e.status, e.failure_reason, e.attempt])).toEqual([
      ["failed", "account_locked", 0],
    ]);

    await chatEnabled("A", true);
    const gone = await prompted("A", "m-gone");
    await approve("A", gone);
    await withOrg(app, ten.A.org, (tx) =>
      revokeChatIdentity(tx, { userId: ten.A.user, identityId: ten.A.identity }),
    );
    expect(await claim("A")).toEqual([]);
    expect((await edits("A")).map((e) => [e.action_id, e.failure_reason])).toContainEqual([
      gone,
      "destination_gone",
    ]);
  });

  it("no runtime role touches the table, a row keeps what it is about, and it goes with its delivery when the account is erased", async () => {
    const a = await prompted("A", "m-a");
    const b = await prompted("B", "m-b");
    await approve("A", a, "reject");
    await approve("B", b, "reject");
    for (const k of KS) {
      await expectDbError(
        withOrg(app, ten[k].org, (tx) => tx.execute(sql`select 1 from chat_prompt_edits`)),
        /permission denied/,
      );
      await expectDbError(
        withOrg(app, ten[k].org, (tx) =>
          tx.execute(sql`update chat_prompt_edits set status = 'done', finished_at = now()`),
        ),
        /permission denied/,
      );
    }
    await expectDbError(
      admin.execute(
        sql`update chat_prompt_edits set action_id = ${b}::uuid where action_id = ${a}::uuid`,
      ),
      /what an edit is about never changes/,
    );
    // An edit of A that names B's delivery is refused where it is written.
    await expectDbError(
      admin.execute(
        sql`insert into chat_prompt_edits (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
            select gen_random_uuid(), ${ten.A.org}::uuid, d.id, ${a}::uuid, 'pending', 0, now(), now()
              from chat_deliveries d join approval_prompts p on p.id = d.prompt_id
             where p.action_id = ${b}::uuid`,
      ),
      /cross-tenant reference/,
    );

    // Nothing of A is left for a worker to do (owner, triggers off: the jobs are not under test).
    await admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update jobs set status = 'done' where org_id = ${ten.A.org}::uuid`);
    });
    const person = randomUUID();
    await admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`pe-${String(n)}@example.com`})`,
    );
    await admin.execute(
      sql`insert into users (id, org_id, display_name, person_id)
          values (gen_random_uuid(), ${ten.A.org}::uuid, 'Owner', ${person}::uuid)`,
    );
    await admin.execute(
      sql`select * from set_account_lock(${ten.A.org}::uuid, 'on', 'ops', 'erasure')`,
    );
    await admin.execute(
      sql`select * from erase_account(${person}::uuid, 'operator one', 'customer request', false)`,
    );
    expect(await edits("A")).toEqual([]);
    expect((await edits("B")).map((e) => e.action_id)).toEqual([b]);
  });
});
