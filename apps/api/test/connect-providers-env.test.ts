// ADR-011 §2.7: the connect apps from the environment, by the rule of the login providers
// (`oauthOf`, auth/config.ts), and the routes' answer when none is wired.
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { startupDiagnostic } from "../src/main.js";
import { ConnectConfigError, connectClientsFromEnv } from "../src/routes/connect-providers.js";

const ID = "notion-client-id";
const SECRET = "notion-secret-0123456789";
const SHOP_ID = "shopify-client-id";
const SHOP_SECRET = "shopify-secret-0123456789";

const refusal = (env: Record<string, string>): Error => {
  try {
    connectClientsFromEnv(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConnectConfigError);
    return e as Error;
  }
  throw new Error("expected a ConnectConfigError");
};

describe("connectClientsFromEnv", () => {
  it("is off with neither variable, or both empty or blank (a sync: false value left empty)", () => {
    expect(connectClientsFromEnv({})).toEqual({});
    for (const [id, secret] of [
      ["", ""],
      ["  ", ""],
      ["", "\t"],
      [" ", " "],
    ])
      expect(
        connectClientsFromEnv({
          LEVYRAIL_OAUTH_NOTION_CLIENT_ID: id,
          LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: secret,
        }),
      ).toEqual({});
  });

  it("turns on each provider whose two variables are set, and only that one", () => {
    expect(
      connectClientsFromEnv({
        LEVYRAIL_OAUTH_NOTION_CLIENT_ID: ID,
        LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET,
      }),
    ).toEqual({ notion: { clientId: ID, clientSecret: SECRET } });
    expect(
      connectClientsFromEnv({
        LEVYRAIL_OAUTH_NOTION_CLIENT_ID: ID,
        LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET,
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SHOP_SECRET,
        // The login providers' variables are not the connect buttons'.
        LEVYRAIL_OAUTH_GOOGLE_CLIENT_ID: "google-client-id",
      }),
    ).toEqual({
      notion: { clientId: ID, clientSecret: SECRET },
      shopify: { clientId: SHOP_ID, clientSecret: SHOP_SECRET },
    });
    // The bounds themselves: 8 and 512 printable characters.
    const lo = "a".repeat(8);
    const hi = "b".repeat(512);
    expect(
      connectClientsFromEnv({
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: lo,
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: hi,
      }),
    ).toEqual({ shopify: { clientId: lo, clientSecret: hi } });
  });

  it("stops the start-up on half a pair, naming both variables and no value", () => {
    expect(refusal({ LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID }).message).toBe(
      "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET is required with LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID",
    );
    expect(refusal({ LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET }).message).toBe(
      "LEVYRAIL_OAUTH_NOTION_CLIENT_ID is required with LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET",
    );
  });

  it("stops the start-up on a blank half, a short, long, spaced or non-printable value, or the id as secret", () => {
    const cases: [Record<string, string>, string][] = [
      // One blank and the other set is not "off" (as `oauthOf`): the blank one is refused.
      [
        { LEVYRAIL_OAUTH_NOTION_CLIENT_ID: "  ", LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET },
        "LEVYRAIL_OAUTH_NOTION_CLIENT_ID must be 8 to 512 printable characters, no spaces",
      ],
      [
        { LEVYRAIL_OAUTH_NOTION_CLIENT_ID: ID, LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: "" },
        "LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET must be 8 to 512 printable characters, no spaces",
      ],
      [
        { LEVYRAIL_OAUTH_NOTION_CLIENT_ID: "", LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET },
        "LEVYRAIL_OAUTH_NOTION_CLIENT_ID must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: "short12",
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SECRET,
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: "c".repeat(513),
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: "has a space",
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: ` ${SHOP_ID}`,
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SHOP_SECRET,
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: "sécret-0123456789",
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET must be 8 to 512 printable characters, no spaces",
      ],
      [
        {
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
          LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET: SHOP_ID,
        },
        "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET must not equal LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID",
      ],
    ];
    for (const [env, message] of cases) {
      const e = refusal(env);
      expect(e.message).toBe(message);
      for (const v of Object.values(env)) if (v.trim() !== "") expect(e.message).not.toContain(v);
      // The entry point prints it as it is: a fixed line with no value.
      expect(startupDiagnostic(e)).toBe(`ConnectConfigError: ${message}`);
    }
  });

  it("a provider that is on does not hide a mistake in the other", () => {
    expect(
      refusal({
        LEVYRAIL_OAUTH_NOTION_CLIENT_ID: ID,
        LEVYRAIL_OAUTH_NOTION_CLIENT_SECRET: SECRET,
        LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID: SHOP_ID,
      }).message,
    ).toBe(
      "LEVYRAIL_OAUTH_SHOPIFY_CLIENT_SECRET is required with LEVYRAIL_OAUTH_SHOPIFY_CLIENT_ID",
    );
  });
});

describe("the connect routes when they are off", () => {
  it("answer 404 not_found, as before they ran, and are no 500", async () => {
    const app = createApp({ db: {} as never, session: { sessionSecret: "s".repeat(40) } });
    for (const provider of ["notion", "shopify"]) {
      for (const [method, path] of [
        ["POST", `/v1/connectors/oauth/${provider}/start`],
        ["GET", `/v1/connectors/oauth/${provider}/callback?code=c&state=s`],
      ] as const) {
        const res = await app.request(path, { method });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(((await res.json()) as { code?: string }).code).toBe("not_found");
      }
    }
  });
});
