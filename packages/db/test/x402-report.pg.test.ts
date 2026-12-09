// REAL POSTGRES: migration 0062 (ADR-009 §2.6; docs/debut/f6-x402-wallet-limit-spec.md §7 items 5,
// 9 and 11) under role levyrail_app: the x402 block of a result report, what a spent hold counts,
// and the mismatch alert. Every case makes its own two tenants (A, B) with the same wallets.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ExecutionReportError,
  type X402ReportedPayment,
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  reportExecutionResult,
  setKillSwitch,
  setWalletLimit,
  transition,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
/** A token with 18 decimals on the same chain: outside the closed list, stored as reported. */
const DAI = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;
const upper = (a: string) => a.toUpperCase().replace("0X", "0x");

describePg("the x402 block of a result report (0062, real Postgres)", () => {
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

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    const made = [
      await delegatedTenant(pgx, `XrA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `XrB${k}`, 1_000_000n),
    ] as [DelegatedTenant, DelegatedTenant];
    for (const t of made)
      for (const wallet of [W1, W2])
        await setWalletLimit(app, t.org, t.user, {
          network: BASE,
          asset: USDC,
          wallet,
          maxPerPayment: null,
          maxPerDay: 100n,
          maxPerMonth: null,
          allowedRecipients: null,
        });
    return made;
  };
  const propose = (t: DelegatedTenant, amount: bigint, wallet: string) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    );
  };
  interface Started {
    t: DelegatedTenant;
    action: string;
    tokenId: string;
    tokenHash: string;
  }
  /** Proposed, approved, with its token: the agent may pay `amount` from `wallet`. */
  const start = async (t: DelegatedTenant, amount = 40n, wallet = W1): Promise<Started> => {
    const action = (await propose(t, amount, wallet)).actionId;
    await withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await issueExecutionTokenChecked(
      app,
      t.org,
      {
        actionId: action,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      },
      new Date(),
    );
    return { t, action, tokenId, tokenHash };
  };
  const paid = (over: Partial<X402ReportedPayment> = {}): X402ReportedPayment => ({
    network: BASE,
    asset: USDC,
    payer: W1,
    payTo: SHOP,
    amount: 40n,
    transaction: `0x${"ab".repeat(32)}`,
    ...over,
  });
  const report = (
    s: Started,
    outcome: "succeeded" | "failed" | "unknown",
    x402?: X402ReportedPayment,
    key = "r1",
    raw?: string,
  ) =>
    withOrg(app, s.t.org, async (tx) => {
      if (raw !== undefined) {
        // A caller that sets the transaction setting itself: untrusted input for the trigger.
        await tx.execute(sql`select set_config('levyrail.x402_report', ${raw}, true)`);
        return tx.execute(
          sql`select * from report_execution_result(${s.action}::uuid, ${s.tokenId}::uuid, ${s.tokenHash},
                ${s.t.keys[0]}::uuid, ${outcome}, null, '{"state":"unknown"}'::jsonb,
                ${`report:${s.action}:raw`}, ${hex(`raw:${s.action}`)}, false)`,
        );
      }
      return reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.t.keys[0],
        outcome,
        externalActionId: x402?.transaction ?? null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}:${key}`,
        fingerprint: hex(`body:${s.action}:${key}`),
        ...(x402 === undefined ? {} : { x402 }),
      });
    });
  const stored = async (action: string) => {
    const reports = await queryRows<{
      network: string;
      asset: string;
      payer: string;
      pay_to: string;
      amount: string;
      mismatch: string[];
    }>(
      pgx.admin,
      sql`select network, asset, payer, pay_to, amount::text, mismatch from x402_reports
          where action_id = ${action}::uuid`,
    );
    const spend = (
      await queryRows<{ kind: string; counted_amount: string | null }>(
        pgx.admin,
        sql`select kind, counted_amount::text from wallet_spend_events
            where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((r) => (r.counted_amount === null ? r.kind : `${r.kind}:${r.counted_amount}`));
    const alerts = await queryRows<{
      rule: string;
      api_key_id: string;
      org_id: string;
      ks: string | null;
    }>(
      pgx.admin,
      sql`select rule, api_key_id, org_id, kill_switch_id as ks from anomaly_alerts
          where action_id = ${action}::uuid`,
    );
    return { reports, spend, alerts };
  };
  const refusedLimit = async (t: DelegatedTenant, amount: bigint) => {
    try {
      await propose(t, amount, W1);
    } catch (e) {
      return (e as { limit?: string }).limit ?? String(e);
    }
    return "admitted";
  };

  it("an equal report is stored, counts the approved amount and raises nothing", async () => {
    const [a, b] = await pair();
    const s = await start(a);
    const sb = await start(b);
    await report(
      s,
      "succeeded",
      paid({ asset: upper(USDC), payer: upper(W1), payTo: upper(SHOP) }),
    );
    // B says "succeeded" and nothing about what it paid: refused (ADR-009 §2.6, #845 item 1).
    await expectDbError(report(sb, "succeeded"), /report_invalid/);
    expect(await stored(s.action)).toEqual({
      reports: [
        { network: BASE, asset: USDC, payer: W1, pay_to: SHOP, amount: "40", mismatch: [] },
      ],
      spend: ["HELD", "SPENT:40"],
      alerts: [],
    });
    // No block: no report, no row, and the hold is still held.
    expect(await stored(sb.action)).toEqual({ reports: [], spend: ["HELD"], alerts: [] });
  });

  it("a succeeded report without the block is refused for either tenant, live or late, and stores nothing; the agent can report again with it", async () => {
    const [a, b] = await pair();
    const count = async (t: DelegatedTenant) =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from execution_reports where org_id = ${t.org}::uuid`,
        )
      )[0]?.n;
    for (const t of [a, b]) {
      const s = await start(t);
      const before = await count(t);
      let caught: unknown;
      try {
        await report(s, "succeeded");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ExecutionReportError);
      expect((caught as ExecutionReportError).code).toBe("report_invalid");
      // The setting set by hand to "no block" is the same report.
      await expectDbError(report(s, "succeeded", undefined, "r1", ""), /report_invalid/);
      expect(await count(t)).toBe(before);
      expect(await stored(s.action)).toEqual({ reports: [], spend: ["HELD"], alerts: [] });
      const [row] = await queryRows<{ execution_status: string }>(
        pgx.admin,
        sql`select execution_status from actions where id = ${s.action}::uuid`,
      );
      expect(row?.execution_status).toBe("DISPATCHING");
      // The same action, now with the block: accepted and counted.
      await report(s, "succeeded", paid({ amount: 45n }), "r2");
      expect((await stored(s.action)).spend).toEqual(["HELD", "SPENT:45"]);
    }
    // Late (a kill switch revoked the token): still refused, never stored as a report that
    // counts nothing. With the block the late report is stored, and the execution is UNKNOWN.
    const [c] = await pair();
    const late = await start(c);
    await setKillSwitch(app, c.org, {
      userId: c.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "test",
    });
    await expectDbError(report(late, "succeeded"), /report_invalid/);
    expect(await stored(late.action)).toEqual({ reports: [], spend: ["HELD"], alerts: [] });
    expect(await report(late, "succeeded", paid(), "r2")).toMatchObject({
      late: true,
      executionStatus: "UNKNOWN",
    });
    expect((await stored(late.action)).spend).toEqual(["HELD"]);
    // Another type's succeeded report needs no block, as before.
    const http = await startDelegated(app, a, a.keys[0]);
    await withOrg(app, a.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: http.action,
        tokenId: http.tokenId,
        tokenHash: http.tokenHash,
        apiKeyId: a.keys[0],
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: "plain",
        fingerprint: hex("plain"),
      }),
    );
  });

  it("failed and unknown need no block; a person's resolution spends the approved amount with nothing reported", async () => {
    const [a] = await pair();
    const failed = await start(a, 30n);
    const unknown = await start(a, 30n, W2);
    await report(failed, "failed");
    await report(unknown, "unknown");
    expect(await stored(failed.action)).toEqual({
      reports: [],
      spend: ["HELD", "RELEASED"],
      alerts: [],
    });
    expect((await stored(unknown.action)).spend).toEqual(["HELD"]);
    await withOrg(app, a.org, (tx) =>
      transition(
        tx,
        a.org,
        unknown.action,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        { kind: "user", id: a.user },
        "operator",
        new Date(),
        "confirmed_executed",
        { note: "checked" },
      ),
    );
    expect(await stored(unknown.action)).toEqual({
      reports: [],
      spend: ["HELD", "SPENT:30"],
      alerts: [],
    });
  });

  it("a higher amount of the same asset is counted; a lower one never lowers the count", async () => {
    const [a, b] = await pair();
    const high = await start(a, 40n);
    const low = await start(a, 40n, W2);
    const ofB = await start(b, 40n);
    await report(high, "succeeded", paid({ amount: 95n }));
    await report(low, "succeeded", paid({ payer: W2, amount: 1n }));
    await report(ofB, "succeeded", paid());
    expect(await stored(high.action)).toMatchObject({
      reports: [{ amount: "95", mismatch: ["amount"] }],
      spend: ["HELD", "SPENT:95"],
      alerts: [],
    });
    expect(await stored(low.action)).toMatchObject({
      reports: [{ amount: "1", mismatch: ["amount"] }],
      spend: ["HELD", "SPENT:40"],
      alerts: [],
    });
    // The day of W1 now holds 95 of 100: recorded, not refused, and the next proposal sees it.
    expect(await refusedLimit(a, 6n)).toBe("per_day");
    expect(await refusedLimit(a, 5n)).toBe("admitted");
    expect(await refusedLimit(b, 60n)).toBe("admitted");
  });

  it.each([
    ["another recipient", { payTo: OTHER }, ["pay_to"], "SPENT:40"],
    [
      "another recipient and a higher amount",
      { payTo: OTHER, amount: 70n },
      ["pay_to", "amount"],
      "SPENT:70",
    ],
    [
      "another asset, 18 decimals",
      { asset: DAI, amount: 5_000_000_000_000_000_000n },
      ["asset", "amount"],
      "SPENT:40",
    ],
    ["another network", { network: "eip155:1", amount: 90n }, ["network", "amount"], "SPENT:40"],
    ["another payer", { payer: W2, amount: 90n }, ["payer", "amount"], "SPENT:40"],
  ] as const)(
    "%s: stored, on the alert list, never a max across units",
    async (_n, over, mismatch, spent) => {
      const [a, b] = await pair();
      const s = await start(a);
      const sb = await start(b);
      await report(s, "succeeded", paid(over));
      await report(sb, "succeeded", paid());
      const got = await stored(s.action);
      expect(got.reports[0]?.mismatch).toEqual(mismatch);
      expect(got.spend).toEqual(["HELD", spent]);
      expect(got.alerts).toEqual([
        { rule: "x402_report_mismatch", api_key_id: a.keys[0], org_id: a.org, ks: null },
      ]);
      expect((await stored(sb.action)).alerts).toEqual([]);
      // Each tenant reads its own rows only.
      for (const [t, own] of [
        [a, 1],
        [b, 0],
      ] as const) {
        const seen = await withOrg(app, t.org, async (tx) => ({
          reports: await queryRows<{ org_id: string }>(tx, sql`select org_id from x402_reports`),
          alerts: await queryRows<{ org_id: string }>(
            tx,
            sql`select org_id from anomaly_alerts where rule = 'x402_report_mismatch'`,
          ),
        }));
        expect(seen.reports.map((r) => r.org_id)).toEqual([t.org]);
        expect(seen.alerts).toHaveLength(own);
      }
    },
  );

  it("a failed report gives the hold back; an unknown one keeps it until a person resolves", async () => {
    const [a] = await pair();
    const failed = await start(a, 30n);
    const executed = await start(a, 30n, W2);
    const notWritten = await start(a, 30n);
    // ADR-009 §2.5 as amended on 8/12/2026 (0080): `failed` gives the hold back only when it
    // names no transaction. Before the amendment this report carried a block; the cases with a
    // transaction are in the last test of this file.
    await report(failed, "failed");
    await report(executed, "unknown", paid({ payer: W2, amount: 55n }));
    await report(notWritten, "unknown", paid({ amount: 30n }));
    expect((await stored(failed.action)).spend).toEqual(["HELD", "RELEASED"]);
    expect((await stored(executed.action)).spend).toEqual(["HELD"]);
    expect((await stored(notWritten.action)).spend).toEqual(["HELD"]);
    const resolve = (s: Started, to: "SUCCEEDED" | "FAILED", reason: string) =>
      withOrg(app, a.org, (tx) =>
        transition(
          tx,
          a.org,
          s.action,
          "execution",
          "UNKNOWN",
          to,
          { kind: "user", id: a.user },
          "operator",
          new Date(),
          reason,
          to === "FAILED" ? { note: "checked", evidence: "checked" } : { note: "checked" },
        ),
      );
    await resolve(executed, "SUCCEEDED", "confirmed_executed");
    await resolve(notWritten, "FAILED", "confirmed_not_written");
    // The resolution moves the hold once, and a paid one counts what was reported.
    expect((await stored(executed.action)).spend).toEqual(["HELD", "SPENT:55"]);
    expect((await stored(notWritten.action)).spend).toEqual(["HELD", "RELEASED"]);
  });

  it("the block is refused for another type and when malformed; a replay stores nothing twice", async () => {
    const [a, b] = await pair();
    const http = await startDelegated(app, a, a.keys[0]);
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        reportExecutionResult(tx, {
          actionId: http.action,
          tokenId: http.tokenId,
          tokenHash: http.tokenHash,
          apiKeyId: a.keys[0],
          outcome: "succeeded",
          externalActionId: null,
          cost: { state: "unknown" },
          idempotencyKey: "r",
          fingerprint: hex("r"),
          x402: paid(),
        }),
      ),
      /only an x402.payment action carries the block/,
    );
    const s = await start(a);
    for (const raw of [
      "[]",
      JSON.stringify({ network: BASE }),
      JSON.stringify({
        network: BASE,
        asset: USDC,
        payer: W1,
        pay_to: SHOP,
        amount: 40,
        transaction: "0x1",
      }),
      JSON.stringify({
        network: BASE,
        asset: USDC,
        payer: W1,
        pay_to: SHOP,
        amount: "040",
        transaction: "0x1",
      }),
      JSON.stringify({
        network: BASE,
        asset: "0x12",
        payer: W1,
        pay_to: SHOP,
        amount: "40",
        transaction: "0x1",
      }),
      JSON.stringify({
        network: BASE,
        asset: USDC,
        payer: W1,
        pay_to: SHOP,
        amount: "40",
        transaction: "a b",
      }),
    ])
      await expectDbError(
        report(s, "succeeded", undefined, "raw", raw),
        /x402_report|x402_reports_|json/i,
      );
    // Nothing of the refused attempts stayed: the action is still waiting for its report.
    expect(await stored(s.action)).toEqual({ reports: [], spend: ["HELD"], alerts: [] });

    await report(s, "succeeded", paid({ payTo: OTHER }));
    await report(s, "succeeded", paid({ payTo: OTHER }));
    const got = await stored(s.action);
    expect(got.reports).toHaveLength(1);
    expect(got.alerts).toHaveLength(1);
    // The runtime role writes neither table; the rows are append-only for everyone.
    for (const q of [
      sql`update x402_reports set mismatch = '{}'`,
      sql`delete from x402_reports`,
      sql`insert into anomaly_alerts (id, org_id, rule, api_key_id, action_id, window_start, window_end, observed, threshold)
          values (gen_random_uuid(), ${b.org}::uuid, 'x402_report_mismatch', ${b.keys[0]}::uuid, ${s.action}::uuid, now(), now() + interval '1 second', 1, 1)`,
    ])
      await expectDbError(
        withOrg(app, b.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
    await expectDbError(pgx.admin.execute(sql`update x402_reports set mismatch = '{}'`), /append/i);
    // An alert cannot point at another tenant's action, even written by the owner.
    await expectDbError(
      pgx.admin.execute(
        sql`insert into anomaly_alerts (id, org_id, rule, api_key_id, action_id, window_start, window_end, observed, threshold)
            values (gen_random_uuid(), ${b.org}::uuid, 'x402_report_mismatch', ${b.keys[0]}::uuid, ${s.action}::uuid, now(), now() + interval '1 second', 1, 1)`,
      ),
      /org/i,
    );
  });

  it("failed with a transaction is not a release: UNKNOWN, the hold stays, a person resolves (ADR-009 §2.5 amended, 0080)", async () => {
    const [a, b] = await pair();
    const execution = async (action: string) => {
      const [x] = await queryRows<{ status: string }>(
        pgx.admin,
        sql`select execution_status as status from actions where id = ${action}::uuid`,
      );
      const events = await queryRows<{ e: string }>(
        pgx.admin,
        sql`select to_status || ':' || source || ':' || coalesce(reason, '-') as e from action_events
            where action_id = ${action}::uuid and axis = 'execution' and source <> 'token'
            order by occurred_at, id`,
      );
      return { status: x?.status, events: events.map((r) => r.e) };
    };
    const resolve = (s: Started, to: "SUCCEEDED" | "FAILED", reason: string) =>
      withOrg(app, s.t.org, (tx) =>
        transition(
          tx,
          s.t.org,
          s.action,
          "execution",
          "UNKNOWN",
          to,
          { kind: "user", id: s.t.user },
          "operator",
          new Date(),
          reason,
          to === "FAILED" ? { note: "checked", evidence: "checked" } : { note: "checked" },
        ),
      );
    // With the block, in both tenants; the answer to the report says UNKNOWN.
    const higher = await start(a, 30n);
    const lower = await start(a, 30n, W2);
    const ofB = await start(b, 30n);
    for (const [s, x] of [
      [higher, paid({ amount: 45n })],
      [lower, paid({ payer: W2, amount: 10n })],
      [ofB, paid({ amount: 30n })],
    ] as const) {
      const answer = await report(s, "failed", x);
      expect(answer).toMatchObject({ outcome: "failed", executionStatus: "UNKNOWN", late: false });
      expect(await execution(s.action)).toEqual({
        status: "UNKNOWN",
        events: ["UNKNOWN:report:failed_with_transaction"],
      });
      expect((await stored(s.action)).spend).toEqual(["HELD"]);
    }
    // The held amount still counts in the day: 30 + 30 held of 100, so 41 more is refused.
    expect(await refusedLimit(b, 71n)).not.toBe("admitted");
    // A transaction named without the block counts the same way.
    const bare = await start(b, 20n, W2);
    const bareAnswer = await withOrg(app, b.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: bare.action,
        tokenId: bare.tokenId,
        tokenHash: bare.tokenHash,
        apiKeyId: b.keys[0],
        outcome: "failed",
        externalActionId: `0x${"cd".repeat(32)}`,
        cost: { state: "unknown" },
        idempotencyKey: `report:${bare.action}:bare`,
        fingerprint: hex(`body:${bare.action}:bare`),
      }),
    );
    expect(bareAnswer.executionStatus).toBe("UNKNOWN");
    expect((await execution(bare.action)).events).toEqual([
      "UNKNOWN:report:failed_with_transaction",
    ]);
    expect((await stored(bare.action)).spend).toEqual(["HELD"]);
    // The same report again is a replay: nothing moves.
    expect(await report(higher, "failed", paid({ amount: 45n }))).toMatchObject({
      replayed: true,
      executionStatus: "UNKNOWN",
    });
    expect((await execution(higher.action)).events).toHaveLength(1);
    // A person resolves: paid counts the larger of approved and reported; not paid releases.
    await resolve(higher, "SUCCEEDED", "confirmed_executed");
    await resolve(lower, "SUCCEEDED", "confirmed_executed");
    await resolve(ofB, "FAILED", "confirmed_not_written");
    await resolve(bare, "SUCCEEDED", "confirmed_executed");
    expect((await stored(higher.action)).spend).toEqual(["HELD", "SPENT:45"]);
    expect((await stored(lower.action)).spend).toEqual(["HELD", "SPENT:30"]);
    expect((await stored(ofB.action)).spend).toEqual(["HELD", "RELEASED"]);
    expect((await stored(bare.action)).spend).toEqual(["HELD", "SPENT:20"]);
    // Without a transaction, `failed` is still a failure and a release.
    const plain = await start(a, 5n);
    expect(await report(plain, "failed")).toMatchObject({ executionStatus: "FAILED" });
    expect(await execution(plain.action)).toEqual({
      status: "FAILED",
      events: ["FAILED:report:-"],
    });
    expect((await stored(plain.action)).spend).toEqual(["HELD", "RELEASED"]);
  });
});
