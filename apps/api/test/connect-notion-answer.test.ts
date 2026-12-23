// ADR-011 §2.5, amended 23/12/2026: the answer of Notion's `authorization_code` grant as its reference
// documents it (developers.notion.com, "Create a token"): `access_token`, `token_type`, `refresh_token`
// (a string, or null), `bot_id`, `workspace_icon`, `workspace_name`, `workspace_id`, `owner`,
// `duplicated_template_id`. The first live connect failed because the old rule refused every answer that
// had a `refresh_token`, and the fake of the older tests never sent one. Configuration only: no tenant
// data and no database here (two-tenant cases: connect-oauth.test.ts).
import type { FetchLike } from "@levyrail/oauth-core";
import { describe, expect, it } from "vitest";
import { exchangeConnectCode } from "../src/routes/connect-providers.js";

const CLIENT = { clientId: "notion-client", clientSecret: "notion-secret-0123456789" };
const TOKEN = "ntn_GRANTEDtoken0123456789";
const REFRESH = "nrt_4991090011501Ejc6Xn4sHguI7jZIN449mKe9PRhpMfNK";

/** Notion's documented answer, every field, with the owner a person. */
const documented = (refresh: string | null): Record<string, unknown> => ({
  access_token: TOKEN,
  token_type: "bearer",
  refresh_token: refresh,
  bot_id: "0b2a2f43-8c6b-4a5d-9d8e-7f1a2b3c4d5e",
  workspace_icon: null,
  workspace_name: "Acme",
  workspace_id: "5c1f0a3e-2b4d-4e6f-8a9b-0c1d2e3f4a5b",
  owner: {
    type: "user",
    user: {
      object: "user",
      id: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a",
      name: "Pat",
      avatar_url: null,
      type: "person",
      person: { email: "pat@example.com" },
    },
  },
  duplicated_template_id: null,
});

const answering =
  (body: unknown): FetchLike =>
  () =>
    Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(body)) });

const exchange = (provider: "notion" | "shopify", body: unknown) =>
  exchangeConnectCode(
    provider,
    {
      client: CLIENT,
      code: "the-code",
      redirectUri: "https://app.levyrail.test/v1/connectors/oauth/notion/callback",
      host: provider === "shopify" ? "acme.myshopify.com" : null,
    },
    answering(body),
  );

describe("the connect exchange against the documented answers (ADR-011 §2.5)", () => {
  it("Notion: the documented answer with a refresh token gives the access token, and only it", async () => {
    await expect(exchange("notion", documented(REFRESH))).resolves.toBe(TOKEN);
  });

  it("Notion: the documented answer with `refresh_token: null` gives the access token", async () => {
    await expect(exchange("notion", documented(null))).resolves.toBe(TOKEN);
  });

  it("Notion: an answer with no `refresh_token` at all still works (older apps)", async () => {
    const without = documented(null);
    delete without.refresh_token;
    await expect(exchange("notion", without)).resolves.toBe(TOKEN);
  });

  it("Notion: any `expires_in` is refused with its own reason, since the page documents none", async () => {
    for (const expires of [3600, null, "3600"])
      await expect(
        exchange("notion", { ...documented(REFRESH), expires_in: expires }),
      ).rejects.toMatchObject({ code: "oauth_failed", reason: "expiring_grant" });
  });

  it("Notion: a refresh token that is not a string or null is refused with its own reason", async () => {
    for (const bad of [5, true, {}, ["r"]])
      await expect(
        exchange("notion", { ...documented(REFRESH), refresh_token: bad }),
      ).rejects.toMatchObject({ code: "oauth_failed", reason: "refresh_token_shape" });
  });

  it("Notion: no access token, a token of the wrong shape, and an answer that is not an object", async () => {
    const none = documented(REFRESH);
    delete none.access_token;
    await expect(exchange("notion", none)).rejects.toMatchObject({ reason: "no_access_token" });
    await expect(
      exchange("notion", { ...documented(REFRESH), access_token: "has a space" }),
    ).rejects.toMatchObject({ reason: "no_access_token" });
    await expect(exchange("notion", ["x"])).rejects.toMatchObject({ reason: "answer_not_object" });
  });

  it("Shopify: a refresh token or an expiry is still refused (its offline token has neither)", async () => {
    const shop = { access_token: "shpat_0123456789abcdef", scope: "read_orders" };
    await expect(exchange("shopify", shop)).resolves.toBe("shpat_0123456789abcdef");
    await expect(exchange("shopify", { ...shop, refresh_token: "r" })).rejects.toMatchObject({
      reason: "refresh_token_refused",
    });
    await expect(exchange("shopify", { ...shop, expires_in: 3600 })).rejects.toMatchObject({
      reason: "expiring_grant",
    });
  });

  it("the refusal carries a closed reason and no value of the answer", async () => {
    let caught: unknown;
    try {
      await exchange("notion", { ...documented(REFRESH), expires_in: 3600 });
    } catch (e) {
      caught = e;
    }
    const { reason, message } = caught as { reason: string; message: string };
    expect(reason).toMatch(/^[a-z_]+$/);
    expect(message + reason).not.toContain(TOKEN);
    expect(message + reason).not.toContain(REFRESH);
  });
});
