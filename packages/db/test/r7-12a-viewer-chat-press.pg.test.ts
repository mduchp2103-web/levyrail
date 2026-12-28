// REAL POSTGRES, R7-12a: a chat press by a person whose role is below `approver` (a viewer) is
// refused by the approvals trigger. The press fails: no approval row, the prompt stays unused (it
// is not answered as `not_pending`, which would say another decision got there first), and the
// action stays PENDING. Org B's approver presses as before. Fixtures as in chat-prompts.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type Db,
  approvalPrompts,
  approvals,
  confirmChatIdentity,
  decideByChatPress,
  listChatIdentities,
  proposeGenericAction,
  redeemChatLinkCode,
  startChatLink,
  users,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const registry = createRegistry([httpRequestAdapter]);
const HOUR = 3_600_000;

describePg("R7-12a: a viewer's chat press (real Postgres)", () => {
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

  it("a viewer's press is refused: nothing decided, the prompt stays open; B's approver decides", async () => {
    const a = await offered("A");
    const b = await offered("B");
    await pgx.admin.execute(sql`update users set role = 'viewer' where id = ${ten.A.user}::uuid`);
    await expect(press("A", a.prompt, "approve")).rejects.toThrow(
      /the approver's role may not decide/,
    );
    expect(await state(a.action)).toBe("PENDING");
    expect(await approvalsOf(a.action)).toEqual([]);
    expect((await prompts(a.action))[0]?.usedAt).toBeNull();
    expect(await press("B", b.prompt, "approve")).toEqual({ outcome: "approved", first: true });
    // Back to approver, the same prompt still decides.
    await pgx.admin.execute(sql`update users set role = 'approver' where id = ${ten.A.user}::uuid`);
    expect(await press("A", a.prompt, "approve")).toEqual({ outcome: "approved", first: true });
  });
});
