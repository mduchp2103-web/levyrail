// REAL POSTGRES: migration 0093 (ADR-014 §2.3, §2.5) under role levyrail_app. A key gets a token
// and reports only for actions of its own kind; a sandbox action gets no chat prompt. Every case
// makes its own two tenants (A, B), each with its own site, one agent with two real keys and a
// sandbox key, a user, a real USD budget and a sandbox budget.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ExecutionReportError,
  ExecutionTokenError,
  actions,
  apiKeys,
  confirmChatIdentity,
  costReservations,
  issueExecutionToken,
  listChatIdentities,
  modelOperations,
  offerChatApproval,
  redeemChatLinkCode,
  reportExecutionResult,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;

interface Sandboxed extends DelegatedTenant {
  /** The tenant as its sandbox key sees it: the sandbox budget in place of the real one. */
  sandbox: DelegatedTenant;
  sandboxKey: string;
}

describePg("a key acts on actions of its own kind only (0093, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const sandboxed = async (name: string): Promise<Sandboxed> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const tag = `si${String(++n).padStart(6, "0")}`;
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(tag),
        scopes: ["actions:write"],
        agentId: t.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [b] = await withOrg(app, t.org, (tx) =>
      queryRows<{ id: string }>(
        tx,
        sql`select ensure_sandbox_budget('USD', 100000::numeric) as id`,
      ),
    );
    return { ...t, sandbox: { ...t, budget: b?.id ?? "" }, sandboxKey: k?.id ?? "" };
  };
  const pair = async (): Promise<[Sandboxed, Sandboxed]> => {
    const k = String(++n);
    return [await sandboxed(`SiA${k}`), await sandboxed(`SiB${k}`)];
  };
  /** An approved action of each kind, without its token. */
  const real = (t: Sandboxed, token = false) => startDelegated(app, t, t.keys[0], { token });
  const sand = (t: Sandboxed, token = false) =>
    startDelegated(app, t.sandbox, t.sandboxKey, { token, sandbox: true });
  const issue = (s: StartedAction, key: string, idempotencyKey = `issue:${String(++n)}`) =>
    withOrg(app, s.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        apiKeyId: key,
        kid: "k1",
        tokenHash: s.tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey,
      }),
    );
  const report = (s: StartedAction, key: string, idempotencyKey = `report:${s.action}`) =>
    withOrg(app, s.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: key,
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
  /** The refusal as the caller sees it: class, code and text. */
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof ExecutionTokenError) return `token ${e.code}: ${e.detail}`;
      if (e instanceof ExecutionReportError) return `report ${e.code}: ${e.detail}`;
      return `other: ${String(e)}`;
    }
    return "succeeded";
  };
  const state = async (t: Sandboxed) =>
    (
      await admin<Record<string, string>>(
        sql`select (select count(*) from execution_tokens where org_id = ${t.org})::text as tokens,
                   (select count(*) from execution_reports where org_id = ${t.org})::text as reports,
                   (select count(*) from action_events where org_id = ${t.org})::text as events,
                   (select string_agg(status, ',' order by id) from cost_reservations where org_id = ${t.org}) as holds`,
      )
    )[0];

  it("a token: the other kind's action is not found, exactly like an action that is not there", async () => {
    const [a, b] = await pair();
    const [ra, sa, sb] = [await real(a), await sand(a), await sand(b)];
    const missing = await refusal(issue({ ...ra, action: crypto.randomUUID() }, a.keys[0]));
    expect(missing).toMatch(/^token action_not_found: /);
    const before = [await state(a), await state(b)];
    for (const attempt of [
      () => issue(ra, a.sandboxKey), // A's sandbox key, A's real action
      () => issue(sa, a.keys[0]), // A's real key, A's sandbox action
      () => issue(sa, a.keys[1]),
      () => issue({ ...sb, org: a.org }, a.sandboxKey), // A's sandbox key, B's sandbox action
      () => issue(sa, b.sandboxKey), // B's sandbox key inside A's org
    ])
      expect(await refusal(attempt())).toBe(missing);
    expect([await state(a), await state(b)]).toEqual(before);
    // Each kind with its own key.
    expect((await issue(ra, a.keys[0], "same")).replayed).toBe(false);
    expect((await issue(sa, a.sandboxKey, "same")).replayed).toBe(false);
    expect((await issue(sb, b.sandboxKey)).replayed).toBe(false);
    // A replay is the issuing kind's only: the other kind's key does not learn the token exists.
    expect((await issue(ra, a.keys[1], "same")).replayed).toBe(true);
    expect((await issue(sa, a.sandboxKey, "same")).replayed).toBe(true);
    expect(await refusal(issue(ra, a.sandboxKey, "same"))).toBe(missing);
    expect(await refusal(issue(sa, a.keys[0], "same"))).toBe(missing);
  });

  it("a report: the other kind's action is not found, with its real token in hand; nothing is written", async () => {
    const [a, b] = await pair();
    const [ra, sa, sb] = [await real(a, true), await sand(a, true), await sand(b, true)];
    const missing = await refusal(report({ ...ra, action: crypto.randomUUID() }, a.keys[0]));
    expect(missing).toMatch(/^report action_not_found: /);
    const before = [await state(a), await state(b)];
    for (const attempt of [
      () => report(ra, a.sandboxKey),
      () => report(sa, a.keys[0]),
      () => report(sa, a.keys[1]),
      () => report({ ...sb, org: a.org }, a.sandboxKey),
      () => report(sa, b.sandboxKey),
    ])
      expect(await refusal(attempt())).toBe(missing);
    expect([await state(a), await state(b)]).toEqual(before);
    expect((await report(ra, a.keys[0])).replayed).toBe(false);
    expect((await report(sa, a.sandboxKey)).replayed).toBe(false);
    expect((await reportDelegated(app, sb, "succeeded")).replayed).toBe(false);
    // The made report replays for its own kind (any key of the agent), never for the other.
    expect((await report(ra, a.keys[1])).replayed).toBe(true);
    expect((await report(sa, a.sandboxKey)).replayed).toBe(true);
    expect(await refusal(report(ra, a.sandboxKey))).toBe(missing);
    expect(await refusal(report(sa, a.keys[0]))).toBe(missing);
    // The sandbox report moved the sandbox hold only.
    const holds = await admin<{ sandbox: boolean; status: string }>(
      sql`select b.sandbox, r.status from cost_reservations r join budgets b on b.id = r.budget_id
           where r.org_id = ${a.org} order by b.sandbox`,
    );
    expect(holds.map((h) => h.sandbox)).toEqual([false, true]);
  });

  it("no chat prompt is offered for a pending sandbox action; a real one is offered", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const code = hex(`code:${String(++n)}`);
      const account = String(700_000 + n);
      await withOrg(app, t.org, (tx) =>
        startChatLink(tx, {
          userId: t.user,
          provider: "telegram",
          codeHmac: code,
          ttlSeconds: 600,
        }),
      );
      await redeemChatLinkCode(app, {
        provider: "telegram",
        externalId: account,
        destination: account,
        destinationLabel: `@h${account}`,
        codeHmac: code,
      });
      const mine = await withOrg(app, t.org, (tx) => listChatIdentities(tx, { userId: t.user }));
      const identityId = mine.find((i) => i.state === "pending")?.id ?? "";
      expect(
        await withOrg(app, t.org, (tx) => confirmChatIdentity(tx, { userId: t.user, identityId })),
      ).toBe("live");
      await withOrg(app, t.org, (tx) =>
        writeNotificationSettings(tx, {
          userId: t.user,
          chatEnabled: true,
          chatCeiling: null,
          destinations: [],
        }),
      );
    }
    /** A PENDING action of `key` with its hold, as a proposal leaves it. */
    const pending = (t: DelegatedTenant, key: string, sandbox: boolean) =>
      withOrg(app, t.org, async (tx) => {
        const name = `pend${String(++n)}`;
        const [x] = await tx
          .insert(actions)
          .values({
            orgId: t.org,
            type: "http.request",
            agentId: t.agent,
            apiKeyId: key,
            sandbox,
            idempotencyKey: name,
            fingerprint: hex(name),
            targetKind: "generic",
            executionMode: "delegated",
            snapshotSchema: "levyrail.action.v1",
            snapshotHash: hex(`snap:${name}`),
            expiresAt: new Date(Date.now() + HOUR),
          })
          .returning();
        const [op] = await tx
          .insert(modelOperations)
          .values({
            orgId: t.org,
            kind: "action",
            actionId: x?.id ?? "",
            currency: "USD",
            costCapMicros: 100n,
          }) // prettier-ignore
          .returning();
        await tx.insert(costReservations).values({
          orgId: t.org,
          budgetId: t.budget,
          operationId: op?.id ?? "",
          amountMicros: 100n,
          expiresAt: new Date(Date.now() + HOUR),
        });
        return x?.id ?? "";
      });
    const offer = (t: DelegatedTenant, actionId: string, withButtons: boolean) =>
      withOrg(app, t.org, (tx) => offerChatApproval(tx, { actionId, withButtons }));
    const made = async (t: DelegatedTenant) =>
      (
        await admin<{ p: string; d: string }>(
          sql`select (select count(*) from approval_prompts where org_id = ${t.org})::text as p,
                     (select count(*) from chat_deliveries where org_id = ${t.org})::text as d`,
        )
      )[0];
    for (const t of [a, b]) {
      const s = await pending(t.sandbox, t.sandboxKey, true);
      const before = await made(t);
      expect(await offer(t, s, true)).toBe(0);
      expect(await offer(t, s, false)).toBe(0);
      expect(await made(t)).toEqual(before);
      const r = await pending(t, t.keys[0], false);
      expect(await offer(t, r, true)).toBe(1);
      expect(await made(t)).toEqual({
        p: String(Number(before?.p) + 1),
        d: String(Number(before?.d) + 1),
      });
    }
  });
});
