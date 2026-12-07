// The check of a pasted read-only key (docs/debut/f1-connectors-spec.md §5b points 2 to 4).
// Pure: the caller supplies the one bounded GET; these tests count what it is asked for.
import { describe, expect, it } from "vitest";
import { type KeyCheckAnswer, type KeyCheckGet, checkPastedKey } from "../src/index.js";

interface Asked {
  host: string;
  path: string;
  headers: Record<string, string>;
}
const fake = (answer: KeyCheckAnswer): { get: KeyCheckGet; asked: Asked[] } => {
  const asked: Asked[] = [];
  return {
    asked,
    get: (host, path, headers) => {
      asked.push({ host, path, headers });
      return Promise.resolve(answer);
    },
  };
};
const scopes = (...handles: string[]) => ({
  status: 200,
  body: { access_scopes: handles.map((handle) => ({ handle })) },
});
const stripe = (secret: string) => ({ provider: "stripe", host: null, secret }) as const;
const shop = { provider: "shopify", host: "acme.myshopify.com", secret: "shpat_abc" } as const;
const notion = { provider: "notion", host: null, secret: "ntn_abc" } as const;

describe("checkPastedKey", () => {
  it("Stripe: a restricted key is checked with one read of refunds at the fixed host", async () => {
    const f = fake({ status: 200, body: { data: [] } });
    expect(await checkPastedKey(stripe("rk_live_abc"), f.get)).toBe("ok");
    expect(f.asked).toEqual([
      {
        host: "api.stripe.com",
        path: "/v1/refunds?limit=1",
        headers: { authorization: "Bearer rk_live_abc" },
      },
    ]);
    // A restricted test key is accepted as well: it is a restricted key.
    expect(await checkPastedKey(stripe("rk_test_abc"), fake({ status: 200, body: {} }).get)).toBe(
      "ok",
    );
  });

  it.each(["sk_live_abc", "sk_test_abc", "pk_live_abc", "whatever", "RK_live_abc"])(
    "Stripe: a key that is not a restricted key is refused without any call: %s",
    async (secret) => {
      const f = fake({ status: 200, body: {} });
      expect(await checkPastedKey(stripe(secret), f.get)).toBe("can_write");
      expect(f.asked).toEqual([]);
    },
  );

  it("Shopify: read_orders and no write scope, asked of the shop host only", async () => {
    const f = fake(scopes("read_orders", "read_products"));
    expect(await checkPastedKey(shop, f.get)).toBe("ok");
    expect(f.asked).toEqual([
      {
        host: "acme.myshopify.com",
        path: "/admin/oauth/access_scopes.json",
        headers: { "x-shopify-access-token": "shpat_abc" },
      },
    ]);
  });

  it("Shopify: any write_ scope is a key that can write", async () => {
    expect(await checkPastedKey(shop, fake(scopes("read_orders", "write_orders")).get)).toBe(
      "can_write",
    );
    expect(await checkPastedKey(shop, fake(scopes("write_products")).get)).toBe("can_write");
  });

  it("Shopify: a scope that holds write_ anywhere can write (unauthenticated_write_*)", async () => {
    expect(
      await checkPastedKey(
        shop,
        fake(scopes("read_orders", "unauthenticated_write_checkouts")).get,
      ),
    ).toBe("can_write");
  });

  it.each([
    ["no read_orders", scopes("read_products")],
    ["no list", { status: 200, body: {} }],
    ["a scope that is not an object", { status: 200, body: { access_scopes: ["read_orders"] } }],
    ["a body that is not JSON", { status: 200, body: null }],
  ])("Shopify: an answer that does not show the read is refused: %s", async (_n, answer) => {
    expect(await checkPastedKey(shop, fake(answer).get)).toBe("refused");
  });

  it("Shopify: a host that is not <shop>.myshopify.com makes no request", async () => {
    for (const host of [
      null,
      "evil.example.com",
      "acme.myshopify.com.evil.com",
      "ACME.myshopify.com",
      "a.b.myshopify.com",
    ]) {
      // prettier-ignore
      const f = fake(scopes("read_orders"));
      expect(await checkPastedKey({ ...shop, host }, f.get)).toBe("refused");
      expect(f.asked).toEqual([]);
    }
  });

  it("Notion: the bot answers for itself at the fixed host", async () => {
    const f = fake({ status: 200, body: { object: "user", type: "bot" } });
    expect(await checkPastedKey(notion, f.get)).toBe("ok");
    expect(f.asked).toEqual([
      {
        host: "api.notion.com",
        path: "/v1/users/me",
        headers: { authorization: "Bearer ntn_abc", "notion-version": "2022-06-28" },
      },
    ]);
    expect(await checkPastedKey(notion, fake({ status: 200, body: { type: "person" } }).get)).toBe(
      "refused",
    );
  });

  it.each([
    [401, "refused"],
    [403, "refused"],
    [404, "refused"],
    [400, "refused"],
    [429, "unavailable"],
    [500, "unavailable"],
    [503, "unavailable"],
    [302, "unavailable"],
  ] as const)("every provider: status %i is %s, and one request was made", async (status, want) => {
    for (const input of [stripe("rk_live_abc"), shop, notion]) {
      const f = fake({ status, body: null });
      expect(await checkPastedKey(input, f.get)).toBe(want);
      expect(f.asked).toHaveLength(1);
    }
  });

  it("a read that did not complete is unavailable; a get that throws is too, with no text", async () => {
    expect(await checkPastedKey(notion, fake("unavailable").get)).toBe("unavailable");
    const boom: KeyCheckGet = () => Promise.reject(new Error("Bearer ntn_abc"));
    expect(await checkPastedKey(notion, boom)).toBe("unavailable");
  });

  it("a host given for a provider that has none makes no request", async () => {
    const f = fake({ status: 200, body: {} });
    expect(await checkPastedKey({ ...stripe("rk_live_a"), host: "x.myshopify.com" }, f.get)).toBe(
      "refused",
    );
    expect(f.asked).toEqual([]);
  });
});
