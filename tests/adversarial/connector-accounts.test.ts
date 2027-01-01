import { randomUUID } from "node:crypto";
import { ConnectorAccount, ConnectorAccountList } from "@levyrail/contracts/api";
import { connectConnectorAccount, connectorKeyFromEnv } from "@levyrail/db";
import { expect, it, vi } from "vitest";
import {
  csrfToken,
  newSessionSecret,
  sealSession,
  SESSION_COOKIE,
} from "../../apps/api/src/auth/session-cookie.js";
import { createApp } from "../../apps/api/src/app.js";
import { verificationItem } from "../../apps/api/src/receipt-json.js";
import { startConnectorSite, providerLookup } from "../../apps/worker/test/connector-site.js";
import { connectorReadPort } from "../../apps/worker/src/verify/connector-read.js";
import { delegatedTenant, startDelegated } from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres, type FreshPostgres } from "../../packages/db/test/pg.js";

vi.mock("@levyrail/db", { spy: true });

const sessionSecret = "connector-fixture-session".repeat(3);
const key = connectorKeyFromEnv({
  LEVYRAIL_CONNECTOR_SECRET_KEY: Buffer.alloc(32, 13).toString("base64"),
});
const path = "/v1/connectors/accounts";

async function session(pg: FreshPostgres, org: string) {
  const [person, user, id] = [randomUUID(), randomUUID(), randomUUID()];
  const { secret, secretHash } = newSessionSecret();
  await pg.adminPool.query("insert into people (id, email) values ($1, $2)", [
    person,
    `${person}@example.test`,
  ]);
  await pg.adminPool.query(
    "insert into users (id, org_id, display_name, person_id) values ($1, $2, 'Tester', $3)",
    [user, org, person],
  );
  await pg.adminPool.query(
    `insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
     select $1, $2, $3, $4, $5, $6, t, t + interval '8 hours' from (select clock_timestamp() as t) c`,
    [id, org, user, person, secretHash, "0".repeat(64)],
  );
  return {
    Cookie: `${SESSION_COOKIE}=${sealSession(sessionSecret, id, secret)}`,
    "X-CSRF-Token": csrfToken(sessionSecret, id),
  };
}

describePg("connector boundaries under levyrail_app", () => {
  it("isolates accounts, refuses observed write scope, and keeps provider credentials out of responses and errors", async () => {
    const pg = await freshPostgres();
    try {
      const A = await delegatedTenant(pg, "Connector A", 1_000_000n);
      const B = await delegatedTenant(pg, "Connector B", 1_000_000n);
      const headers = [await session(pg, A.org), await session(pg, B.org)] as const;
      const secrets = ["rk_test_round3_fixture_A", "rk_test_round3_fixture_B"];
      const logs: unknown[] = [];
      let reads = 0;
      const app = (available: boolean) =>
        createApp({
          db: pg.app,
          session: { sessionSecret },
          logger: { error: (...args) => void logs.push(args) },
          connectors: {
            key: available ? key : connectorKeyFromEnv({}),
            get: async (host) => {
              reads++;
              await Promise.resolve();
              if (host === "api.notion.com") throw new Error(secrets[0]);
              return {
                status: 200,
                body: { access_scopes: [{ handle: "read_orders" }, { handle: "write_orders" }] },
              };
            },
          },
        });
      const online = app(true);
      const request = async (
        side: 0 | 1,
        method: string,
        url: string,
        body?: unknown,
        on = online,
      ) => {
        const response = await on.request(url, {
          method,
          headers: { ...headers[side], "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        for (const secret of secrets) expect(text).not.toContain(secret);
        return { status: response.status, body: JSON.parse(text) as unknown };
      };
      const stripe = (side: 0 | 1) => ({
        provider: "stripe",
        label: "Stripe",
        secret: secrets[side],
        read_only_confirmed: true,
      });
      expect(await request(0, "POST", path, stripe(0), app(false))).toMatchObject({
        status: 503,
        body: { code: "service_unavailable" },
      });
      expect(reads).toBe(0);
      expect(
        await request(1, "POST", path, {
          ...stripe(1),
          provider: "shopify",
          host: "b-shop.myshopify.com",
        }),
      ).toMatchObject({ status: 422, body: { code: "credential_can_write" } });
      expect(await request(0, "POST", path, { ...stripe(0), provider: "notion" })).toMatchObject({
        status: 503,
        body: { code: "provider_unavailable" },
      });
      const storeFailure = new Error("fixture connector storage unavailable");
      vi.mocked(connectConnectorAccount).mockRejectedValueOnce(storeFailure);
      expect(await request(0, "POST", path, stripe(0))).toMatchObject({ status: 500 });
      expect(logs).toEqual([["unhandled error", storeFailure]]);
      const ids = await Promise.all(
        ([0, 1] as const).map(async (side) => {
          const created = await request(side, "POST", path, stripe(side));
          expect(created.status).toBe(201);
          return ConnectorAccount.parse(created.body).id;
        }),
      );
      for (const side of [0, 1] as const) {
        expect((await request(side, "DELETE", `${path}/${ids[1 - side]}`)).status).toBe(404);
        const listed = ConnectorAccountList.parse((await request(side, "GET", path)).body);
        expect(listed.data.map((account) => [account.id, account.revoked_at])).toEqual([
          [ids[side], null],
        ]);
      }
      const at = "2026-12-07T10:00:00.000Z";
      const evidence = { provider: "stripe", verdict: "unknown", error: "no_credential" };
      const row = {
        id: randomUUID(),
        check: "connector_read",
        result: "unknown",
        addressClass: null,
      };
      const [item] = verificationItem({ ...row, evidence }, at);
      expect(item?.evidence).toMatchObject({ error: "no_credential", object_id: null });
      const site = await startConnectorSite();
      try {
        for (const [tenant, status, secret] of [
          [A, 401, secrets[0]],
          [B, 403, secrets[1]],
        ] as const) {
          const started = await startDelegated(pg.app, tenant, tenant.keys[0]);
          site.seen.length = 0;
          const endpoint = "/v1/refunds?payment_intent=pi_fixture&limit=100";
          site.routes.set(`api.stripe.com ${endpoint}`, { status, json: { error: "fixture" } });
          const read = connectorReadPort(
            {
              db: pg.worker,
              key,
              devPort: site.port,
              read: {
                devPrivateHosts: new Set(["api.stripe.com"]),
                ca: site.ca,
                lookup: providerLookup,
                env: { LEVYRAIL_ENV: "development" },
                timeoutMs: 2000,
              },
            },
            tenant.org,
          );
          expect(
            await read({
              provider: "stripe",
              operation: "refunds_for_payment",
              action_id: started.action,
              params: {
                provider: "stripe",
                payment: { kind: "payment_intent", id: "pi_fixture" },
                amount_minor: "1",
                currency: "USD",
              },
            }),
          ).toEqual({ result: "unavailable", code: "no_credential" });
          expect(
            site.seen.map(({ method, path: requested, headers }) => [
              method,
              requested,
              headers.authorization,
            ]),
          ).toEqual([["GET", endpoint, `Bearer ${secret}`]]);
        }
      } finally {
        await site.close();
      }
      for (const secret of secrets) expect(JSON.stringify(logs)).not.toContain(secret);
    } finally {
      await pg.close();
    }
  });
});
