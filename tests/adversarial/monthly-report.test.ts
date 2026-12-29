import {
  ExecutionTokenResponse,
  MonthlyReport,
  ProposeGenericActionResponse,
} from "@levyrail/contracts/api";
import { createHash } from "node:crypto";
import {
  budgets,
  insertPolicyVersion,
  reportExecutionResult,
  setWalletLimit,
  withOrg,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { createRegistry, customAdapter } from "../../packages/actions-core/src/index.js";
import { tenant } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { describePg } from "../../packages/db/test/pg.js";
import { x402PaymentAdapter } from "../../packages/x402-payment/src/index.js";
import { tokenKeys, useApiFixture } from "../critical/api-fixture.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

const network = "eip155:84532";
const asset = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const wallet = "0x1111111111111111111111111111111111111111";
const payTo = "0x2222222222222222222222222222222222222222";

describePg("F3 monthly report for sibling organizations", () => {
  const fixture = useApiFixture();

  it("keeps sibling clients separate and reconciles each UTC month's reported ledger amounts", async () => {
    const f = fixture();
    const siblingId = await createOrg(f.pg.admin, "Sibling", "seller", f.parentOrg);
    const sibling = await tenant(f.pg.admin, "Sibling", 2, siblingId);
    const clients = [f.A, sibling, f.B] as const;
    const api = createApp({
      db: f.pg.app,
      apiKey: { pepper: "fixture-pepper".repeat(3) },
      session: { sessionSecret: auditSessionSecret },
      registry: createRegistry([customAdapter, x402PaymentAdapter]),
      tokenKeys,
    });
    const post = (path: string, key: string, body: unknown, idem: string) =>
      api.request(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `"${idem}"`,
        },
        body: JSON.stringify(body),
      });
    const enroll = async (client: typeof sibling) => {
      await f.pg.admin
        .insert(budgets)
        .values({ orgId: client.org, currency: "USD", limitMicros: 10_000_000n });
      await withOrg(f.pg.app, client.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: client.org,
          document: {
            schema: "levyrail.policy.v1",
            default: "REQUIRE_APPROVAL",
            rules: [
              {
                id: "report-fixture",
                effect: "ALLOW",
                when: { action_type: ["custom.*", "x402.payment"] },
              },
            ],
          },
          documentHash: "a".repeat(64),
          createdByUserId: client.user,
        }),
      );
      const key = await f.key(client.org, ["actions:write"], { agentId: client.agent });
      const session = await personSession(f.pg, client.org);
      return { key, session };
    };
    const [a, b, outsider] = await Promise.all(clients.map(enroll));
    if (!a || !b || !outsider) throw new Error("Missing report fixtures");
    await setWalletLimit(f.pg.app, f.A.org, f.A.user, {
      network,
      asset,
      wallet,
      maxPerPayment: null,
      maxPerDay: null,
      maxPerMonth: null,
      allowedRecipients: null,
    });

    const complete = async (key: string, tag: string, micros: string, amount?: string) => {
      const proposal = await post(
        "/v1/actions",
        key,
        {
          type: amount === undefined ? "custom.monthly_fixture" : "x402.payment",
          payload:
            amount === undefined
              ? { memo: tag }
              : {
                  network,
                  asset,
                  wallet,
                  pay_to: payTo,
                  amount,
                  resource: "https://shop.example.test/report",
                },
          estimate: { amount_micros: amount === undefined ? "1000" : "0", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        `propose-${tag}`,
      );
      expect(proposal.status).toBe(201);
      const { action_id: id } = ProposeGenericActionResponse.parse(await proposal.json());
      const token = await post(`/v1/actions/${id}/execution-token`, key, {}, `token-${tag}`);
      expect(token.status).toBe(201);
      const { execution_token } = ExecutionTokenResponse.parse(await token.json());
      if (amount === undefined) {
        const result = await post(
          `/v1/actions/${id}/result`,
          key,
          {
            execution_token,
            outcome: "succeeded",
            cost: {
              state: "reported",
              items: [{ provider_id: "fixture", provider_request_id: tag, amount_micros: micros }],
            },
          },
          `report-${tag}`,
        );
        expect(result.status).toBe(201);
        return id;
      }
      // The public report route does not forward the x402 block yet. Record and replay it
      // through the normal 0062 DB function before checking the HTTP report's projection.
      const { rows } = await f.pg.adminPool.query<{ id: string; api_key_id: string }>(
        "select id, api_key_id from execution_tokens where org_id = $1 and action_id = $2",
        [f.A.org, id],
      );
      const binding = rows[0];
      if (!binding) throw new Error("Missing execution token for payment");
      const fingerprint = createHash("sha256").update(tag).digest("hex");
      const record = () =>
        withOrg(f.pg.app, f.A.org, (tx) =>
          reportExecutionResult(tx, {
            actionId: id,
            tokenId: binding.id,
            tokenHash: createHash("sha256").update(execution_token).digest("hex"),
            apiKeyId: binding.api_key_id,
            outcome: "succeeded",
            externalActionId: null,
            cost: { state: "unknown" },
            idempotencyKey: `report-${tag}`,
            fingerprint,
            x402: {
              network,
              asset,
              payer: wallet,
              payTo,
              amount: BigInt(amount),
              transaction: "0x" + "ab".repeat(32),
            },
          }),
        );
      expect(await record()).toMatchObject({ replayed: false });
      expect(await record()).toMatchObject({ replayed: true });
      return id;
    };
    const older = await complete(a.key, "older", "31");
    const newer = await complete(a.key, "newer", "41");
    const other = await complete(b.key, "sibling", "73");
    const foreign = await complete(outsider.key, "foreign", "97");
    const amount = "9007199254740993";
    const payment = await complete(a.key, "payment", "0", amount);

    // Keep token and settlement clocks real. Shift only fixture proposal times to either side
    // of the UTC month boundary, following the API report integration fixture.
    const conn = await f.pg.adminPool.connect();
    try {
      await conn.query("begin");
      await conn.query("set local session_replication_role = replica");
      await conn.query("update actions set created_at = $1 where id = $2", [
        "2026-10-31T23:59:59.999Z",
        older,
      ]);
      await conn.query("update actions set created_at = $1 where id = any($2::uuid[])", [
        "2026-11-01T00:00:00.000Z",
        [newer, other, foreign, payment],
      ]);
      await conn.query("commit");
    } catch (error) {
      await conn.query("rollback");
      throw error;
    } finally {
      conn.release();
    }
    const read = async (headers: HeadersInit, month: string) => {
      const response = await api.request(`/v1/report?month=${month}`, { headers });
      expect(response.status).toBe(200);
      return MonthlyReport.parse(await response.json());
    };
    const october = await read(a.session.headers, "2026-10");
    const november = await read(a.session.headers, "2026-11");
    expect(october.rows.map((r) => r.action_id)).toEqual([older]);
    expect(october.cost).toMatchObject([
      { metered_micros: "31", self_reported_micros: "31", measured_micros: "0" },
    ]);
    expect(november.rows.map((r) => r.action_id).sort()).toEqual([newer, payment].sort());
    expect(november.cost).toMatchObject([
      { metered_micros: "41", self_reported_micros: "41", measured_micros: "0" },
    ]);
    const { rows } = await f.pg.adminPool.query<{
      network: string;
      asset: string;
      amount: string;
      payments: number;
    }>(
      "select network, asset, sum(amount)::text as amount, count(*)::int as payments from x402_reports where org_id = $1 group by network, asset",
      [f.A.org],
    );
    expect(rows).toEqual([{ network, asset, amount, payments: 1 }]);
    expect(november.x402_payments).toEqual(rows);
    for (const [person, actionId, micros] of [
      [b, other, "73"],
      [outsider, foreign, "97"],
    ] as const) {
      const report = await read(person.session.headers, "2026-11");
      expect(report.rows.map((r) => r.action_id)).toEqual([actionId]);
      expect(report.cost).toMatchObject([{ self_reported_micros: micros }]);
      expect(report.x402_payments).toEqual([]);
    }
  });
});
