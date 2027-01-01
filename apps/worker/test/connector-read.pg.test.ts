// REAL POSTGRES + a local HTTPS server as the providers: the worker's `connector_read` port
// (docs/debut/f1-connectors-spec.md §4, §5, §8.2, §8.3). Two tenants, A and B, each with its own
// accounts and its own Shopify shop; every action has a token as an agent's would.
import { randomBytes } from "node:crypto";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import {
  type ConnectorProvider,
  connectConnectorAccount,
  executionTokens,
  reportExecutionResult,
  revokeConnectorAccount,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { CONNECTOR_READ_MAX_BYTES, connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

describePg("connector_read port (real Postgres, fake providers)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "rk_test_SECRET_OF_A", b: "rk_test_SECRET_OF_B" };

  const deps = (over: Record<string, unknown> = {}) => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
    ...over,
  });
  const connect = async (
    t: DelegatedTenant,
    provider: ConnectorProvider,
    secret: string,
    host: string | null = null,
  ) => {
    const id = crypto.randomUUID();
    return connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider,
      label: "Main",
      host,
      // F1 §5c: a Shopify account reads refunds with the `read_orders` it was granted at connect.
      ...(provider === "shopify" ? { readScopes: ["read_orders"] as const } : {}),
      sealed: sealConnectorSecret(key, { orgId: t.org, accountId: id, provider, host }, secret),
    });
  };
  const call = (
    t: DelegatedTenant,
    req: ConnectorReadRequest,
    over: Record<string, unknown> = {},
  ): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(over), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const stripeReq = (s: StartedAction, pi = "pi_1"): ConnectorReadRequest => ({
    provider: "stripe",
    operation: "refunds_for_payment",
    params: {
      provider: "stripe",
      payment: { kind: "payment_intent", id: pi },
      amount_minor: "500",
      currency: "USD",
    },
    action_id: s.action,
  });
  const shopifyReq = (s: StartedAction, shop: string): ConnectorReadRequest => ({
    provider: "shopify",
    operation: "refunds_for_order",
    params: {
      provider: "shopify",
      shop,
      order: { id: "4501" },
      amount_minor: "1050",
      currency: "USD",
    },
    action_id: s.action,
  });
  const refund = (id: string, pi: string, created = 1_800_000_000) => ({
    id,
    object: "refund",
    amount: 500,
    currency: "usd",
    status: "succeeded",
    created,
    payment_intent: pi,
    charge: null,
    // Things the port must not carry on.
    metadata: { customer_note: "PRIVATE NOTE" },
    destination_details: { card: { reference: "CARD-REF" } },
  });
  const issuedAt = async (s: StartedAction) =>
    (
      await withOrg(pgx.app, s.org, (tx) =>
        tx
          .select({ at: executionTokens.issuedAt })
          .from(executionTokens)
          .where(eq(executionTokens.actionId, s.action)),
      )
    )[0]?.at.toISOString();

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "CrA", 1_000_000n);
    b = await delegatedTenant(pgx, "CrB", 1_000_000n);
    await connect(a, "stripe", SECRET.a);
    await connect(a, "shopify", SECRET.a, "a-shop.myshopify.com");
    await connect(b, "shopify", SECRET.b, "b-shop.myshopify.com");
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  it("Stripe: A's refunds are read with A's key, by GET, and only ids, amounts, statuses and times come back", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100", {
      status: 200,
      json: { object: "list", has_more: false, data: [refund("re_1", "pi_1")] },
    });
    const r = await call(a, stripeReq(s));
    expect(r).toEqual({
      result: "ok",
      context: { token_issued_at: await issuedAt(s), reported_object_id: null },
      truncated: false,
      objects: [
        {
          id: "re_1",
          payment_intent: "pi_1",
          charge: null,
          amount_minor: "500",
          currency: "USD",
          status: "succeeded",
          created_at: "2027-01-15T08:00:00.000Z",
        },
      ],
    });
    expect(site.seen).toHaveLength(1);
    expect(site.seen[0]).toMatchObject({ method: "GET", host: "api.stripe.com" });
    expect(site.seen[0]?.headers.authorization).toBe(`Bearer ${SECRET.a}`);
    expect(site.seen[0]?.headers.cookie).toBeUndefined();
    const text = JSON.stringify(r);
    for (const leak of [SECRET.a, "PRIVATE NOTE", "CARD-REF"]) expect(text).not.toContain(leak);

    // More than one page is said, not hidden.
    site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100", {
      status: 200,
      json: { object: "list", has_more: true, data: [] },
    });
    expect(await call(a, stripeReq(s))).toMatchObject({ result: "ok", truncated: true });
  });

  it("Stripe: the refund the agent reported is read by id too, so one of another payment is seen", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    await withOrg(pgx.app, a.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId: "re_other",
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
    site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100", {
      status: 200,
      json: { object: "list", has_more: false, data: [] },
    });
    site.routes.set("api.stripe.com /v1/refunds/re_other", {
      status: 200,
      json: refund("re_other", "pi_OTHER"),
    });
    const r = await call(a, stripeReq(s));
    expect(r).toMatchObject({
      result: "ok",
      context: { reported_object_id: "re_other" },
      objects: [{ id: "re_other", payment_intent: "pi_OTHER" }],
    });
    expect(site.seen.map((x) => `${x.method} ${x.path}`)).toEqual([
      "GET /v1/refunds?payment_intent=pi_1&limit=100",
      "GET /v1/refunds/re_other",
    ]);
  });

  it("B has no Stripe account: no_credential, and nothing is sent; A's key is never used for B", async () => {
    const s = await startDelegated(pgx.app, b, b.keys[0]);
    expect(await call(b, stripeReq(s))).toEqual({ result: "unavailable", code: "no_credential" });
    // An action of A asked through B's port: not B's action, nothing is read.
    const sa = await startDelegated(pgx.app, a, a.keys[0]);
    expect(await call(b, stripeReq(sa))).toEqual({ result: "unavailable", code: "read_failed" });
    // No key configured, or another key: the secret does not open.
    expect(await call(a, stripeReq(sa), { key: null })).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(await call(a, stripeReq(sa), { key: { id: "k1", key: randomBytes(32) } })).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(site.seen).toEqual([]);
  });

  it("Shopify: the token goes to the account's shop only; a payload naming another shop gets nothing", async () => {
    const sa = await startDelegated(pgx.app, a, a.keys[0]);
    const sb = await startDelegated(pgx.app, b, b.keys[0]);
    const body = {
      refunds: [
        {
          id: 9001,
          order_id: 4501,
          created_at: "2027-01-15T09:00:00+01:00",
          note: "PRIVATE NOTE",
          transactions: [
            { kind: "refund", status: "success", amount: "10.00", currency: "USD" },
            { kind: "refund", status: "success", amount: "0.50", currency: "USD" },
            { kind: "sale", status: "success", amount: "99.00", currency: "USD" },
          ],
        },
      ],
    };
    const path = "/admin/api/2025-01/orders/4501/refunds.json?limit=250";
    site.routes.set(`a-shop.myshopify.com ${path}`, { status: 200, json: body });
    expect(await call(a, shopifyReq(sa, "a-shop.myshopify.com"))).toMatchObject({
      result: "ok",
      objects: [
        {
          id: "9001",
          order_id: "4501",
          amount_minor: "1050",
          currency: "USD",
          status: "success",
          created_at: "2027-01-15T08:00:00.000Z",
        },
      ],
    });
    expect(site.seen).toHaveLength(1);
    expect(site.seen[0]).toMatchObject({ method: "GET", host: "a-shop.myshopify.com" });
    expect(site.seen[0]?.headers["x-shopify-access-token"]).toBe(SECRET.a);
    expect(site.seen[0]?.headers.authorization).toBeUndefined();

    // A shop the agent controls, and the other tenant's shop: account_mismatch, no request.
    site.seen.length = 0;
    for (const shop of ["evil.myshopify.com", "b-shop.myshopify.com"])
      expect(await call(a, shopifyReq(sa, shop))).toEqual({
        result: "unavailable",
        code: "account_mismatch",
      });
    expect(await call(b, shopifyReq(sb, "a-shop.myshopify.com"))).toEqual({
      result: "unavailable",
      code: "account_mismatch",
    });
    expect(site.seen).toEqual([]);
    // B reads its own shop with its own token; an order that is not there is an empty list.
    expect(await call(b, shopifyReq(sb, "b-shop.myshopify.com"))).toMatchObject({
      result: "ok",
      objects: [],
    });
    expect(site.seen[0]?.headers["x-shopify-access-token"]).toBe(SECRET.b);
  });

  it("the bounds: no redirect is followed, an oversized answer is cut, no answer is unavailable", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    const list = "api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100";
    const code = async () => {
      const r = await call(a, stripeReq(s));
      return r.result === "unavailable" ? r.code : "ok";
    };
    site.routes.set(list, { redirect: `https://evil.myshopify.com:${String(site.port)}/steal` });
    expect(await code()).toBe("read_failed");
    site.routes.set(list, { redirect: "/v1/elsewhere" });
    expect(await code()).toBe("read_failed");
    // One request each: the redirect target never saw the key.
    expect(site.seen.map((x) => x.host)).toEqual(["api.stripe.com", "api.stripe.com"]);

    site.routes.set(list, {
      status: 200,
      text: `{"data":[],"pad":"${"x".repeat(CONNECTOR_READ_MAX_BYTES)}"}`,
    });
    expect(await code()).toBe("read_failed");
    site.routes.set(list, { status: 200, text: "<html>not json</html>" });
    expect(await code()).toBe("read_failed");
    site.routes.set(list, { status: 401, json: { error: { message: "Invalid API Key" } } });
    expect(await code()).toBe("no_credential");
    site.routes.set(list, { status: 403, json: { error: { message: "Forbidden" } } });
    expect(await code()).toBe("no_credential");
    site.routes.set(list, { status: 503, text: "down" });
    expect(await code()).toBe("provider_unavailable");
    site.routes.set(list, "hang");
    expect(await code()).toBe("provider_unavailable");
    expect(site.seen.every((x) => x.method === "GET")).toBe(true);
  });

  it("Notion and Slack: only the named properties, and a hash of the text, come back", async () => {
    const c = await delegatedTenant(pgx, "CrN", 1_000_000n);
    await connect(c, "notion", "ntn_SECRET");
    await connect(c, "slack", "xoxb-SECRET");
    const s = await startDelegated(pgx.app, c, c.keys[0]);
    const rich = (t: string) => [{ plain_text: t }];
    site.routes.set("api.notion.com /v1/pages/page-1", {
      status: 200,
      json: {
        id: "page-1",
        last_edited_time: "2027-01-15T08:01:00.000Z",
        archived: false,
        properties: {
          Status: { type: "select", select: { name: "Done" } },
          Count: { type: "number", number: 3 },
          Paid: { type: "checkbox", checkbox: true },
          Title: { type: "title", title: [...rich("Order "), ...rich("7")] },
          Secret: { type: "rich_text", rich_text: rich("CUSTOMER CONTENT") },
          People: { type: "people", people: [] },
        },
      },
    });
    const want = { kind: "string" as const, value: "x" };
    const notion = await call(c, {
      provider: "notion",
      operation: "page",
      params: {
        provider: "notion",
        page: { id: "page-1" },
        properties: {
          Status: want,
          Count: want,
          Paid: want,
          Title: want,
          People: want,
          Gone: want,
        },
      },
      action_id: s.action,
    });
    expect(notion).toMatchObject({
      result: "ok",
      truncated: false,
      objects: [
        {
          id: "page-1",
          last_edited_time: "2027-01-15T08:01:00.000Z",
          archived: false,
          properties: {
            Status: { kind: "string", value: "Done" },
            Count: { kind: "number", value: "3" },
            Paid: { kind: "boolean", value: "true" },
            Title: { kind: "string", value: "Order 7" },
          },
        },
      ],
    });
    expect(JSON.stringify(notion)).not.toContain("CUSTOMER CONTENT");
    expect(site.seen[0]?.headers).toMatchObject({
      authorization: "Bearer ntn_SECRET",
      "notion-version": "2022-06-28",
    });

    const issued = Math.floor(Date.parse((await issuedAt(s)) ?? "") / 1000);
    site.routes.set(
      `slack.com /api/conversations.history?channel=C123&oldest=${String(issued - 1)}&limit=200`,
      {
        status: 200,
        json: {
          ok: true,
          has_more: false,
          messages: [{ ts: "1800000000.000200", text: "refund done", user: "U1" }],
        },
      },
    );
    const slack = await call(c, {
      provider: "slack",
      operation: "channel_history",
      params: { provider: "slack", channel: "C123", text_sha256: hex("refund done") },
      action_id: s.action,
    });
    expect(slack).toMatchObject({
      result: "ok",
      truncated: false,
      objects: [
        {
          id: "C123:1800000000.000200",
          channel: "C123",
          text_sha256: hex("refund done"),
          posted_at: "2027-01-15T08:00:00.000200Z",
        },
      ],
    });
    expect(JSON.stringify(slack)).not.toContain("refund done");
    // Slack answers 200 with ok:false for a bad token or channel: nothing is concluded.
    site.routes.set(
      `slack.com /api/conversations.history?channel=C123&oldest=${String(issued - 1)}&limit=200`,
      { status: 200, json: { ok: false, error: "invalid_auth" } },
    );
    expect(
      await call(c, {
        provider: "slack",
        operation: "channel_history",
        params: { provider: "slack", channel: "C123", text_sha256: hex("x") },
        action_id: s.action,
      }),
    ).toEqual({ result: "unavailable", code: "read_failed" });
  });

  it("Webflow: the live item of each tenant with its own token; only the named fields come back; no account, no call", async () => {
    const COLLECTION = "5f".repeat(12);
    const ITEM = { a: "a1".repeat(12), b: "b2".repeat(12) };
    const t = {
      a: await delegatedTenant(pgx, "CrWa", 1_000_000n),
      b: await delegatedTenant(pgx, "CrWb", 1_000_000n),
    };
    await connect(t.a, "webflow", "wf_SECRET_OF_A");
    await connect(t.b, "webflow", "wf_SECRET_OF_B");
    const req = (
      s: StartedAction,
      item: string,
      collection = COLLECTION,
    ): ConnectorReadRequest => ({
      provider: "webflow",
      operation: "live_item",
      params: {
        provider: "webflow",
        collection: { id: collection },
        item: { id: item },
        fields: {
          name: { kind: "string", value: "x" },
          stock: { kind: "number", value: "1" },
          featured: { kind: "boolean", value: "true" },
          ratio: { kind: "number", value: "1" },
          missing: { kind: "string", value: "x" },
        },
      },
      action_id: s.action,
    });
    for (const k of ["a", "b"] as const)
      site.routes.set(`api.webflow.com /v2/collections/${COLLECTION}/items/${ITEM[k]}/live`, {
        status: 200,
        json: {
          id: ITEM[k],
          lastPublished: "2027-01-15T08:01:00.123Z",
          lastUpdated: "2027-01-15T08:00:00.000Z",
          isDraft: false,
          isArchived: false,
          fieldData: {
            name: `Item of ${k}`,
            stock: 7,
            featured: true,
            ratio: 0.5,
            body: "CUSTOMER CONTENT",
            image: { url: "https://cdn.example/x.png" },
          },
        },
      });
    const started = {
      a: await startDelegated(pgx.app, t.a, t.a.keys[0]),
      b: await startDelegated(pgx.app, t.b, t.b.keys[0]),
    };
    for (const k of ["a", "b"] as const) {
      site.seen.length = 0;
      const got = await call(t[k], req(started[k], ITEM[k]));
      expect(got).toEqual({
        result: "ok",
        context: { token_issued_at: await issuedAt(started[k]), reported_object_id: null },
        objects: [
          {
            id: ITEM[k],
            last_published: "2027-01-15T08:01:00.123Z",
            is_draft: false,
            is_archived: false,
            // A fraction is not a whole number, an object is not a plain kind: both absent.
            fields: {
              name: { kind: "string", value: `Item of ${k}` },
              stock: { kind: "number", value: "7" },
              featured: { kind: "boolean", value: "true" },
            },
          },
        ],
        truncated: false,
      });
      expect(JSON.stringify(got)).not.toContain("CUSTOMER CONTENT");
      expect(site.seen).toHaveLength(1);
      expect(site.seen[0]).toMatchObject({
        method: "GET",
        host: "api.webflow.com",
        path: `/v2/collections/${COLLECTION}/items/${ITEM[k]}/live`,
      });
      expect(site.seen[0]?.headers.authorization).toBe(`Bearer wf_SECRET_OF_${k.toUpperCase()}`);
    }
    // 404: the item is not live in that collection. No object, and not an error.
    expect(await call(t.a, req(started.a, "c3".repeat(12)))).toMatchObject({
      result: "ok",
      objects: [],
    });
    // An id that is not a Webflow id never becomes a path: nothing is sent.
    site.seen.length = 0;
    for (const bad of [
      "../../sites",
      "A1".repeat(12),
      "a1".repeat(11),
      `${"a1".repeat(12)}/live`,
    ]) {
      expect(await call(t.a, req(started.a, bad))).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
      expect(await call(t.a, req(started.a, ITEM.a, bad))).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
    }
    expect(site.seen).toEqual([]);
    // An answer without the item's own flags, or with a time that is not one, is not read as an item.
    for (const json of [
      { id: ITEM.a, lastPublished: null, isArchived: false, fieldData: {} },
      { id: ITEM.a, lastPublished: "yesterday", isDraft: false, isArchived: false, fieldData: {} },
      { lastPublished: null, isDraft: false, isArchived: false, fieldData: {} },
    ]) {
      site.routes.set(`api.webflow.com /v2/collections/${COLLECTION}/items/${ITEM.a}/live`, {
        status: 200,
        json,
      });
      expect(await call(t.a, req(started.a, ITEM.a))).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
    }
    // Never published: the item is read, with no publish time.
    site.routes.set(`api.webflow.com /v2/collections/${COLLECTION}/items/${ITEM.a}/live`, {
      status: 200,
      json: { id: ITEM.a, lastPublished: null, isDraft: true, isArchived: false, fieldData: {} },
    });
    expect(await call(t.a, req(started.a, ITEM.a))).toMatchObject({
      result: "ok",
      objects: [{ id: ITEM.a, last_published: null, is_draft: true, fields: {} }],
    });
    // A tenant with no Webflow account (a of the suite): no_credential and nothing is sent.
    site.seen.length = 0;
    const other = await startDelegated(pgx.app, a, a.keys[0]);
    expect(await call(a, req(other, ITEM.a))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    // B's action read as A: not an action of A, so nothing is read.
    expect(await call(t.a, req(started.b, ITEM.b))).toEqual({
      result: "unavailable",
      code: "read_failed",
    });
    expect(site.seen).toEqual([]);
  });

  it("a revoked account: later reads end no_credential", async () => {
    const c = await delegatedTenant(pgx, "CrC", 1_000_000n);
    const acc = await connect(c, "stripe", "rk_test_C");
    const s = await startDelegated(pgx.app, c, c.keys[0]);
    site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100", {
      status: 200,
      json: { object: "list", has_more: false, data: [] },
    });
    expect(await call(c, stripeReq(s))).toMatchObject({ result: "ok" });
    await revokeConnectorAccount(pgx.app, c.org, { userId: c.user, accountId: acc.id });
    site.seen.length = 0;
    expect(await call(c, stripeReq(s))).toEqual({ result: "unavailable", code: "no_credential" });
    expect(site.seen).toEqual([]);
  });
});
