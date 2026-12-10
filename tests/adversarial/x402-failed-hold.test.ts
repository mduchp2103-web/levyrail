// ADR-009 §2.5 as amended on 8/12 (issue #845 item 2, migration 0080): a `failed` report on an
// x402.payment that names a transaction is not a release. The execution goes UNKNOWN
// (`failed_with_transaction`), the wallet hold stays HELD, and the day stays full; a `failed`
// report with no transaction still releases. Two tenants. The proposal goes through the ordinary
// DB proposal, as in x402-wallet.test.ts (POST /v1/actions for x402.payment has its own tests since
// #1013); the report goes through the real result route.
import { type SetWalletLimitRequest, WalletLimitList } from "@levyrail/contracts/api";
import { proposeGenericAction, verifyApiKey, withOrg } from "@levyrail/db";
import { beforeEach, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { createRegistry } from "../../packages/actions-core/src/index.js";
import { describePg } from "../../packages/db/test/pg.js";
import { x402PaymentAdapter } from "../../packages/x402-payment/src/index.js";
import { json, tokenKeys, useApiFixture } from "../critical/api-fixture.js";
import {
  agentKey,
  delegatedWorld,
  report,
  requestToken,
  type Side,
} from "../critical/delegated.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const currency = {
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
} as const;
const wallet = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const registry = createRegistry([x402PaymentAdapter]);
const pepper = "fixture-pepper".repeat(3);

describePg(
  "x402: failed with a transaction keeps A UNKNOWN and HELD without touching B's wallet",
  () => {
    const fixture = useApiFixture();
    let sessions: Record<Side, Awaited<ReturnType<typeof personSession>>>;
    let api: ReturnType<typeof createApp>;

    beforeEach(async () => {
      const f = fixture();
      await delegatedWorld(f);
      sessions = { A: await personSession(f.pg, f.A.org), B: await personSession(f.pg, f.B.org) };
      api = createApp({
        db: f.pg.app,
        apiKey: { pepper },
        session: { sessionSecret: auditSessionSecret },
        tokenKeys,
      });
    });

    const setLimits = async (side: Side, perDay: bigint | null, perPayment: bigint | null) => {
      const body: SetWalletLimitRequest = {
        ...currency,
        wallet,
        // ADR-009a §2.2: every call here creates the wallet's row.
        if_version: null,
        max_per_payment: perPayment === null ? null : perPayment.toString(),
        max_per_day: perDay === null ? null : perDay.toString(),
        max_per_month: null,
        allowed_recipients: [recipient],
      };
      const r = await api.request("/v1/wallets/limits", {
        method: "PUT",
        headers: { ...sessions[side].headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(201);
    };
    const readLimits = (side: Side) =>
      api.request("/v1/wallets/limits", { headers: sessions[side].headers });
    const pay = async (side: Side, amount: bigint, idempotencyKey: string) => {
      const f = fixture();
      const t = f[side];
      const { keyId } = await verifyApiKey(f.pg.app, agentKey(f, side), { pepper });
      const now = new Date();
      return withOrg(f.pg.app, t.org, (tx) =>
        proposeGenericAction(
          tx,
          { orgId: t.org, agentId: t.agent },
          {
            idempotencyKey,
            apiKeyId: keyId,
            type: "x402.payment",
            registry,
            refuseUnderKillSwitch: true,
            estimate: { amount_micros: "0", currency: "USD" },
            expiresAt: new Date(now.getTime() + 60_000),
            maxExpiresAt: new Date(now.getTime() + 3_600_000),
            payload: {
              ...currency,
              wallet,
              pay_to: recipient,
              amount: amount.toString(),
              resource: "https://shop.example.test/report",
            },
          },
          now,
        ),
      );
    };
    /** Proposed, approved by a person of `side` and given a token: `{ id, token }`. */
    const dispatched = async (side: Side, amount: bigint, idem: string) => {
      const f = fixture();
      const { actionId } = await pay(side, amount, idem);
      const { rows } = await f.pg.adminPool.query<{ snapshot_hash: string }>(
        "select snapshot_hash from actions where id = $1 and org_id = $2",
        [actionId, f[side].org],
      );
      const decision = await f.post(`/v1/approvals/${actionId}/decision`, f.keys[`human${side}`], {
        decision: "approve",
        snapshot_hash: rows[0]?.snapshot_hash,
      });
      expect(decision.status).toBe(201);
      const r = await requestToken(f, side, actionId, `token-${idem}`);
      expect(r.status).toBe(201);
      return {
        id: actionId,
        token: ((await json(r)) as { execution_token: string }).execution_token,
      };
    };
    const walletEvents = async (actionId: string) =>
      (
        await fixture().pg.adminPool.query<{ kind: string }>(
          "select kind from wallet_spend_events where action_id = $1 order by recorded_at, id",
          [actionId],
        )
      ).rows.map((r) => r.kind);
    const unknownEvents = async (actionId: string) =>
      (
        await fixture().pg.adminPool.query<{ source: string; reason: string }>(
          "select source, reason from action_events where action_id = $1 and to_status = 'UNKNOWN'",
          [actionId],
        )
      ).rows;
    const executionStatus = async (actionId: string) =>
      (
        await fixture().pg.adminPool.query<{ execution_status: string }>(
          "select execution_status from actions where id = $1",
          [actionId],
        )
      ).rows[0]?.execution_status;

    it("a failed report naming a transaction leaves UNKNOWN and HELD, and the day stays full (#845 item 2)", async () => {
      const f = fixture();
      for (const side of ["A", "B"] as const) await setLimits(side, 10n, 10n);
      const transaction = `0x${"ab".repeat(32)}`;
      // A: the x402 block names the transaction (ADR-009 §2.6: copied to external_action_id).
      const a = await dispatched("A", 10n, "failed-with-block");
      const ra = await report(
        f,
        "A",
        a.id,
        {
          execution_token: a.token,
          outcome: "failed",
          cost: { state: "unknown" },
          x402: { ...currency, payer: wallet, pay_to: recipient, amount: "10", transaction },
        },
        "report-a",
      );
      // B: no block, but a transaction in external_action_id still names one (§2.5 amendment).
      const b = await dispatched("B", 10n, "failed-with-external-id");
      const rb = await report(
        f,
        "B",
        b.id,
        {
          execution_token: b.token,
          outcome: "failed",
          external_action_id: `0x${"cd".repeat(32)}`,
          cost: { state: "unknown" },
        },
        "report-b",
      );
      const observed = {
        answers: [ra.status, rb.status],
        statuses: [await json(ra), await json(rb)].map(
          (x) => (x as { execution_status?: string }).execution_status,
        ),
        stored: [await executionStatus(a.id), await executionStatus(b.id)],
        unknown: [await unknownEvents(a.id), await unknownEvents(b.id)],
        wallet: [await walletEvents(a.id), await walletEvents(b.id)],
      };
      expect(observed).toEqual({
        answers: [201, 201],
        statuses: ["UNKNOWN", "UNKNOWN"],
        stored: ["UNKNOWN", "UNKNOWN"],
        unknown: [
          [{ source: "report", reason: "failed_with_transaction" }],
          [{ source: "report", reason: "failed_with_transaction" }],
        ],
        wallet: [["HELD"], ["HELD"]],
      });
      // The held amount keeps counting in its day: the same amount again is refused per_day.
      for (const side of ["A", "B"] as const)
        await expect(pay(side, 10n, "same-day-again")).rejects.toMatchObject({
          code: "wallet_limit_exceeded",
          limit: "per_day",
          held: 10n,
        });
      for (const side of ["A", "B"] as const)
        expect(WalletLimitList.parse(await json(await readLimits(side))).data).toMatchObject([
          { totals: { held_today: "10" } },
        ]);
    });

    it("control: a failed report without a transaction releases the hold, per tenant", async () => {
      const f = fixture();
      for (const side of ["A", "B"] as const) await setLimits(side, 10n, 10n);
      const a = await dispatched("A", 10n, "failed-no-tx");
      const b = await dispatched("B", 10n, "kept-by-b");
      const r = await report(
        f,
        "A",
        a.id,
        { execution_token: a.token, outcome: "failed", cost: { state: "unknown" } },
        "report-no-tx",
      );
      expect(r.status).toBe(201);
      expect(((await json(r)) as { execution_status: string }).execution_status).toBe("FAILED");
      expect(await walletEvents(a.id)).toEqual(["HELD", "RELEASED"]);
      expect(await walletEvents(b.id)).toEqual(["HELD"]);
      await pay("A", 10n, "after-release");
      await expect(pay("B", 1n, "b-still-full")).rejects.toMatchObject({
        code: "wallet_limit_exceeded",
        limit: "per_day",
      });
    });
  },
);
