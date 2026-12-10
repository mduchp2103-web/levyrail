// The last step of F1b and F1c at the API (issues #953, #1046; F1c spec §4.2, F1 §5): the Search
// Console type and the three content types can be proposed, each plans the one `connector_read`,
// and a Shopify publish whose shop is not the org's connected account is refused at propose.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import {
  actions,
  budgets,
  connectConnectorAccount,
  revokeConnectorAccount,
  sealConnectorSecret,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const SHOP_A = "acme-store.myshopify.com";
const SHOP_B = "other-store.myshopify.com";
const PAYLOADS: Record<string, Record<string, unknown>> = {
  "search_console.submit_sitemap": {
    site_url: "sc-domain:example.com",
    feedpath: "https://www.example.com/sitemap.xml",
  },
  "notion.create_page": {
    parent: { database_id: "59833787-2cf9-4fdf-8782-e53db20768a5" },
    title: "Brief: spring campaign",
    properties: { Status: "Draft" },
  },
  "shopify.publish_product": { shop: SHOP_A, handle: "blue-mug", title: "Blue mug" },
  "shopify.publish_article": {
    shop: SHOP_A,
    blog_id: "841564295",
    handle: "spring-sale",
    title: "Spring sale",
  },
};
const TYPES = Object.keys(PAYLOADS);
const PUBLISH = ["shopify.publish_product", "shopify.publish_article"];
const propose = async (o: Org, type: string, idem: string, over: Record<string, unknown> = {}) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      payload: { ...PAYLOADS[type], ...over },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));
const connectShop = (o: Org, host: string) => {
  const id = crypto.randomUUID();
  const binding = { orgId: o.org, accountId: id, provider: "shopify" as const, host };
  return connectConnectorAccount(t.db, o.org, {
    id,
    userId: o.user,
    provider: "shopify",
    label: "Shop",
    host,
    readScopes: ["read_products", "read_content"],
    sealed: sealConnectorSecret({ id: "k1", key: Buffer.alloc(32, 7) }, binding, "shpat_read"),
  });
};

describe("proposing a Search Console or F1c connector action", () => {
  it("each of the four types is proposable, delegated, and plans the one connector_read", async () => {
    for (const type of TYPES) {
      const r = await propose(t.A, type, `k-${type}`);
      expect(r.status, type).toBe(201);
      const id = (await json(r)).action_id as string;
      const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
      expect(a?.type, type).toBe(type);
      expect(a?.plannedChecks, type).toEqual(["connector_read"]);
      expect(a?.executionMode, type).toBe("delegated");
    }
    expect(await rows(t.A)).toHaveLength(4);
    expect(await rows(t.B)).toEqual([]);
  });

  it("an invalid payload of each type is 422 and stores nothing", async () => {
    for (const [type, over] of [
      ["search_console.submit_sitemap", { site_url: "http://example.com/" }],
      ["search_console.submit_sitemap", { feedpath: "https://other.example.net/sitemap.xml" }],
      ["notion.create_page", { title: "" }],
      ["shopify.publish_product", { handle: "Blue Mug" }],
      ["shopify.publish_product", { blog_id: "841564295" }],
      ["shopify.publish_article", { blog_id: "0" }],
      ["shopify.publish_article", { shop: "acme-store.example.com" }],
    ] as const) {
      const r = await propose(t.A, type, crypto.randomUUID(), over);
      expect(r.status, `${type} ${JSON.stringify(over)}`).toBe(422);
      expect((await json(r)).code).toBe("invalid_payload");
    }
    expect(await rows(t.A)).toEqual([]);
  });

  it("a Shopify publish naming a shop that is not the org's connected account is refused, per org", async () => {
    await connectShop(t.A, SHOP_A);
    await connectShop(t.B, SHOP_B);
    for (const type of PUBLISH) {
      // A names B's shop: refused, nothing stored. B names its own: accepted.
      const bad = await propose(t.A, type, `bad-${type}`, { shop: SHOP_B });
      expect(bad.status, type).toBe(422);
      const problem = await json(bad);
      expect(problem.code).toBe("invalid_payload");
      expect(problem.detail).toBe("account_mismatch");
      expect((await propose(t.B, type, `own-${type}`, { shop: SHOP_B })).status).toBe(201);
      expect((await propose(t.B, type, `bad-${type}`, { shop: SHOP_A })).status).toBe(422);
      expect((await propose(t.A, type, `own-${type}`)).status).toBe(201);
    }
    expect((await rows(t.A)).map((a) => a.type).sort()).toEqual(PUBLISH.toSorted());
    expect((await rows(t.B)).map((a) => a.type).sort()).toEqual(PUBLISH.toSorted());
  });

  it("with no live account any shop is accepted: nothing can be sent to it", async () => {
    for (const type of PUBLISH) {
      expect((await propose(t.A, type, `1-${type}`, { shop: SHOP_B })).status).toBe(201);
      const account = await connectShop(t.A, SHOP_A);
      expect((await propose(t.A, type, `2-${type}`, { shop: SHOP_B })).status).toBe(422);
      await revokeConnectorAccount(t.db, t.A.org, { userId: t.A.user, accountId: account.id });
      expect((await propose(t.A, type, `3-${type}`, { shop: SHOP_B })).status).toBe(201);
    }
  });

  it("a Search Console site is not held against a Shopify account, and another site's proposal is accepted: the read finds no account", async () => {
    await connectShop(t.A, SHOP_A);
    const r = await propose(t.A, "search_console.submit_sitemap", "k1", {
      site_url: "https://blog.example.net/",
      feedpath: "https://blog.example.net/sitemap.xml",
    });
    expect(r.status).toBe(201);
    expect((await propose(t.A, "notion.create_page", "k2")).status).toBe(201);
  });
});
