import {
  ActionReceiptV1,
  ActionStatusV1,
  BudgetStatus,
  ExecutionTokenResponse,
} from "@levyrail/contracts/api";
import {
  cmsSites,
  confirmChatIdentity,
  createApiKey,
  insertPolicyVersion,
  listChatIdentities,
  redeemChatLinkCode,
  startChatLink,
  withOrg,
  writeNotificationSettings,
} from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { call, PEPPER } from "../../apps/api/test/actions-harness.js";
import { hex } from "../../packages/db/test/action-fixtures.js";
import { delegatedTenant } from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { missingId, tokenKeys } from "../critical/api-fixture.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

describePg("ADR-014 sandbox lifecycle through the action API", () => {
  it("binds sandbox to the verified key and finishes without using live budget or queuing a send", async () => {
    const pg = await freshPostgres();
    try {
      const app = createApp({
        db: pg.app,
        apiKey: { pepper: PEPPER },
        sandboxBudgetLimitMicros: 10_000n,
        tokenKeys,
        session: { sessionSecret: auditSessionSecret },
      });

      const setup = async (side: string, account: string) => {
        const t = await delegatedTenant(pg, side, 10_000n);
        const code = hex(`sandbox-chat:${side}`);
        await pg.admin.insert(cmsSites).values({
          orgId: t.org,
          kind: "wordpress",
          baseUrl: `https://site-${account}.example.test`,
          credentialRef: "FIXTURE",
        });
        const { rows } = await pg.adminPool.query<{ id: string }>(
          "select id from cms_sites where org_id = $1",
          [t.org],
        );
        expect(rows).toHaveLength(2);
        expect(rows.map(({ id }) => id)).toContain(t.site);
        await withOrg(pg.app, t.org, async (tx) => {
          await insertPolicyVersion(tx, {
            orgId: t.org,
            createdByUserId: t.user,
            documentHash: hex(`sandbox-policy:${side}`),
            document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
          });
          await startChatLink(tx, {
            userId: t.user,
            provider: "telegram",
            codeHmac: code,
            ttlSeconds: 600,
          });
        });
        await redeemChatLinkCode(pg.app, {
          provider: "telegram",
          externalId: account,
          destination: account,
          destinationLabel: `@fixture${account}`,
          codeHmac: code,
        });
        await withOrg(pg.app, t.org, async (tx) => {
          const [identity] = await listChatIdentities(tx, { userId: t.user });
          expect(identity?.state).toBe("pending");
          if (!identity) throw new Error("Missing test identity");
          expect(await confirmChatIdentity(tx, { userId: t.user, identityId: identity.id })).toBe(
            "live",
          );
          await writeNotificationSettings(tx, {
            userId: t.user,
            chatEnabled: true,
            chatCeiling: null,
            destinations: [],
          });
        });
        const key = async (sandbox: boolean) =>
          (
            await createApiKey(
              pg.admin,
              t.org,
              ["actions:write", "actions:read", "receipts:read"],
              {
                pepper: PEPPER,
                agentId: t.agent,
                sandbox,
              },
            )
          ).key;
        return {
          org: t.org,
          live: await key(false),
          sandbox: await key(true),
          session: await personSession(pg, t.org),
        };
      };
      const A = await setup("Sandbox A", "6101");
      const B = await setup("Sandbox B", "6102");
      const body = {
        type: "custom.sandbox_audit",
        payload: { text: "Synthetic action" },
        estimate: { amount_micros: "1000", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const propose = async (key: string) => {
        const r = await call(app, "POST", "/v1/actions", key, body, "fixture-action");
        expect(r.status).toBe(201);
        return (await r.json()) as { action_id: string; snapshot_hash: string };
      };
      const readBudget = async (key: string) => {
        const r = await call(app, "GET", "/v1/budget?currency=USD", key);
        expect(r.status).toBe(200);
        return BudgetStatus.parse(await r.json());
      };
      const refuses = async (response: Response) => {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: "not_found" });
      };

      const liveBudgetsBeforeProposal = await Promise.all([readBudget(A.live), readBudget(B.live)]);
      const sand = await Promise.all([propose(A.sandbox), propose(B.sandbox)]);
      for (const [i, t] of [A, B].entries()) {
        const action = sand[i];
        const other = [A, B][1 - i];
        const foreign = sand[1 - i];
        if (!action || !foreign || !other) throw new Error("Missing test fixture");
        expect(await readBudget(t.live)).toEqual(liveBudgetsBeforeProposal[i]);
        for (const [key, sandbox] of [
          [t.live, true],
          [t.sandbox, false],
        ] as const) {
          const forged = await call(
            app,
            "POST",
            "/v1/actions",
            key,
            { ...body, sandbox },
            "forged",
          );
          expect([forged.status, ((await forged.json()) as { code: string }).code]).toEqual([
            400,
            "validation_failed",
          ]);
        }
        const live = await propose(t.live);
        const status = await call(app, "GET", `/v1/actions/${live.action_id}`, t.live);
        expect(status.status).toBe(200);
        expect(ActionStatusV1.parse(await status.json()).sandbox).toBe(false);
        const base = `/v1/actions/${action.action_id}`;
        const liveBudget = await readBudget(t.live);
        expect(liveBudget.held_micros).toBe("1000");
        for (const [key, id] of [
          [t.live, action.action_id],
          [t.sandbox, live.action_id],
          [t.sandbox, foreign.action_id],
        ] as const) {
          await refuses(await call(app, "GET", `/v1/actions/${id}/receipt`, key));
        }
        expect((await call(app, "GET", `/v1/actions/${missingId}`, t.sandbox)).status).toBe(404);
        const approved = await app.request(`/v1/approvals/${action.action_id}/decision`, {
          method: "POST",
          headers: { ...t.session.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve", snapshot_hash: action.snapshot_hash }),
        });
        expect(approved.status).toBe(201);
        for (const wrong of [t.live, other.sandbox])
          await refuses(await call(app, "POST", `${base}/execution-token`, wrong, {}, "refused"));
        const issued = await call(app, "POST", `${base}/execution-token`, t.sandbox, {}, "issue");
        expect(issued.status).toBe(201);
        const { execution_token } = ExecutionTokenResponse.parse(await issued.json());
        const result = {
          execution_token,
          outcome: "succeeded",
          cost: {
            state: "reported",
            items: [
              {
                provider_id: "sandbox-fixture",
                provider_request_id: `call-${i}`,
                amount_micros: "17",
              },
            ],
          },
        };
        for (const wrong of [t.live, other.sandbox])
          await refuses(await call(app, "POST", `${base}/result`, wrong, result, "refused"));
        const reported = await call(app, "POST", `${base}/result`, t.sandbox, result, "report");
        expect(reported.status).toBe(201);
        const receipt = await call(app, "GET", `${base}/receipt`, t.sandbox);
        expect(receipt.status).toBe(200);
        expect(ActionReceiptV1.parse(await receipt.json())).toMatchObject({
          action_id: action.action_id,
          sandbox: true,
          execution: { status: "SUCCEEDED" },
        });
        expect(await readBudget(t.live)).toEqual(liveBudget);
        const { rows } = await pg.adminPool.query<{ action_id: string }>(
          "select action_id from approval_prompts where org_id = $1",
          [t.org],
        );
        expect(rows).toEqual([{ action_id: live.action_id }]);
        const deliveries = await pg.adminPool.query<{ action_id: string }>(
          `select p.action_id from chat_deliveries d
           join approval_prompts p on p.id = d.prompt_id and p.org_id = d.org_id
           where d.org_id = $1 and d.channel = 'telegram'`,
          [t.org],
        );
        expect(deliveries.rows).toEqual([{ action_id: live.action_id }]);
      }
    } finally {
      await pg.close();
    }
  });
});
