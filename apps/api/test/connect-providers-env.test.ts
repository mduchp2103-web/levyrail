// ADR-011 §2.7: the connect apps from the environment, by the rules of the login providers.
import { expect, it } from "vitest";
import { ConnectConfigError, connectClientsFromEnv } from "../src/routes/connect-providers.js";

const ID = "notion-client-id";
const SECRET = "notion-secret-0123456789";

it("a provider is on only with both variables; both absent or both empty is off", () => {
  expect(connectClientsFromEnv({})).toEqual({});
  expect(
    connectClientsFromEnv({
      LEVYRAIL_OAUTH_NOTION_CLIENT_ID: "",
      LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: " ",
    }),
  ).toEqual({});
  expect(
    connectClientsFromEnv({
      LEVYRAIL_OAUTH_NOTION_CLIENT_ID: ID,
      LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET,
    }),
  ).toEqual({ notion: { clientId: ID, clientSecret: SECRET } });
});

it("half a pair, a short or spaced value, or the id as secret stops the start-up, naming no value", () => {
  for (const env of [
    { LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: ID },
    { LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SECRET },
    { LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: "short", LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SECRET },
    { LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: ID, LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: "has a space" },
    { LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: ID, LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: ID },
  ]) {
    let error: unknown;
    try {
      connectClientsFromEnv(env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConnectConfigError);
    expect((error as Error).message).toMatch(/^LEVYRAIL_OAUTH_SHOPIFY_CLIENT_/);
    for (const v of Object.values(env)) expect((error as Error).message).not.toContain(v);
  }
});
